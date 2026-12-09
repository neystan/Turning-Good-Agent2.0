// web_search 工具和 Exa 公开 MCP 的连接（阶段文档 A-5 的 5.2、5.3）。
// 用 pi-mcp 调用 Exa 的 web_search_exa：第一次搜索时才连接，整个连接过程最多等一个请求的超时，之后一直复用；
// 连接层面的失败丢掉客户端，重新连接再试一次。
import { awaitWithContext, type Context } from "@earendil-works/chord/context";
import { defineTool } from "@earendil-works/pi-durable";
import {
	type CallToolResult,
	type LlmContent,
	McpClient,
	McpConnectionClosedError,
	McpError,
	McpHttpError,
	McpSessionExpiredError,
	McpTimeoutError,
	type McpTransport,
	StreamableHttpTransport,
	toLlmContent,
} from "@earendil-works/pi-mcp";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { clip } from "./clip.ts";
import { errorReason } from "./error-reason.ts";

const EXA_URL = "https://mcp.exa.ai/mcp";
/** 一次请求最多等多久，和 pi-mcp 的默认值一样。整个连接过程（initialize 和之后的那条通知）也按这个。 */
const TIMEOUT_MS = 30_000;
const DEFAULT_RESULTS = 5;
/** 出错说明里 Exa 给的文字最多这么多个字符（按码点算），超出的部分换成"…"。 */
const REMOTE_TEXT_MAX_CHARS = 200;

const DESCRIPTION = [
	"Search the web and return the most relevant results, each with its title, URL, publication date when known,",
	"and passages from the page that match the query.",
	"Write the query as a description of the page you are looking for, not just a list of keywords.",
	"To read a full page, use web_fetch.",
].join(" ");

/** 只给测试用的参数：Exa 的地址（换成本机的假服务）和请求超时。tga serve 不传，用默认值；它们不是配置项。 */
export type ExaOptions = {
	readonly url?: string;
	readonly timeoutMs?: number;
};

/** 一个 MCP 客户端和它的连接过程。ready 在连上时完成；连接失败或者超时没连上时出错。 */
type Session = { readonly client: McpClient; readonly ready: Promise<void> };

/**
 * Exa 公开 MCP 的连接。后端启动时建好交给 TGA 扩展，建的时候不联网，后端启动不依赖 Exa。
 * 第一次搜索时才连接，之后一直复用；同时到达的几次搜索共用这一次连接。关闭后端时，在 Harness 关闭之后调用 close()。
 */
export class ExaConnection {
	readonly #url: string;
	readonly #timeoutMs: number;
	/** 正在连接或已经连上的客户端；还没连、连接失败或者被丢掉以后为 undefined。 */
	#session: Session | undefined;
	#closed = false;

	/** 只记下地址和超时，不联网。 */
	constructor(options: ExaOptions = {}) {
		this.#url = options.url ?? EXA_URL;
		this.#timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
	}

	/** 请求超时的秒数，出错说明里用。 */
	get timeoutSeconds(): number {
		return this.#timeoutMs / 1000;
	}

	/**
	 * 调用 Exa 的一个工具，context 的中止信号能随时结束这次调用。连接层面的失败（连接被关闭、会话过期、网络错误）
	 * 丢掉这个客户端，重新连接再试一次，还失败就抛出；Exa 的回答本身是错误（HTTP 状态、协议错误）、超时或者中止时不重试。
	 */
	async callTool(name: string, args: Record<string, unknown>, context: Context): Promise<CallToolResult> {
		const signal = context.abortSignal;
		for (let attempt = 1; ; attempt++) {
			const session = this.#connect();
			try {
				// 连接是几次搜索共用的：中止只结束这一次等待，不打断连接。
				await awaitWithContext(session.ready, context);
				return await session.client.callTool(name, args, { signal });
			} catch (error) {
				if (!isConnectionFailure(error) || signal?.aborted) throw error;
				this.#drop(session);
				if (attempt === 2) throw error;
			}
		}
	}

	/**
	 * 断开连接，之后不再连接。关闭后端时调用；没连过时什么都不做，正在连接时立刻停下。
	 * 断开时出错也不抛出，不影响后端接着关闭。
	 */
	async close(): Promise<void> {
		this.#closed = true;
		const session = this.#session;
		this.#session = undefined;
		await session?.client.close().catch(() => {});
	}

	/**
	 * 取当前的客户端：还没有时新建一个并开始连接（客户端名 tgagent；不开服务端推送用的 GET 流，搜索用不到）。
	 * 连接失败或超时时这个客户端已经关闭，这里把它清掉，下次搜索重新连接。
	 * ready 建好就挂一个空的 catch：开始时中止信号已经触发的调用不等它（awaitWithContext 直接拒绝），
	 * 没有别的调用在等时，连接失败就成了未处理的拒绝，Node 会因此结束后端进程。等它的调用照样各自拿到错误。
	 */
	#connect(): Session {
		if (this.#closed) throw new McpConnectionClosedError("后端正在关闭");
		if (this.#session !== undefined) return this.#session;
		const client = new McpClient({ name: "tgagent", version: "1.0", requestTimeoutMs: this.#timeoutMs });
		const transport = new StreamableHttpTransport({ url: this.#url, openGetStream: false });
		const session: Session = {
			client,
			ready: connectWithin(client, transport, this.#timeoutMs).then(
				() => {},
				(error: unknown) => {
					if (this.#session === session) this.#session = undefined;
					throw error;
				},
			),
		};
		session.ready.catch(() => {});
		this.#session = session;
		return session;
	}

	/** 连接层面出错以后丢掉这个客户端：断开它，下次搜索重新连接。已经被换掉时只断开它。 */
	#drop(session: Session): void {
		if (this.#session === session) this.#session = undefined;
		session.client.close().catch(() => {});
	}
}

/**
 * 连接 client，整个过程（initialize 和之后的 notifications/initialized）最多等 timeoutMs。pi-mcp 只给 initialize
 * 设了超时，那条通知没有：网络卡住（不断开也不回包）时，要等 Node fetch 自己的超时（全仓审阅第 20 项）。
 * 到时关闭客户端，传输层随之中止还没发完的请求；按请求超时出错，出错说明和请求超时一样，不算连接层面的失败，不重试。
 */
async function connectWithin(client: McpClient, transport: McpTransport, timeoutMs: number): Promise<void> {
	let timer: NodeJS.Timeout | undefined;
	const timedOut = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			reject(new McpTimeoutError(timeoutMs));
			client.close().catch(() => {});
		}, timeoutMs);
	});
	try {
		// race 同时等着两边：超时以后 connect 才出错，也不会成为未处理的拒绝。
		await Promise.race([client.connect(transport), timedOut]);
	} finally {
		clearTimeout(timer);
	}
}

/** 连接层面的失败：连接被关闭、会话过期，或者网络错误（Node 的 fetch 报成 TypeError，pi-mcp 判断能否重试时也这样认）。 */
function isConnectionFailure(error: unknown): boolean {
	return (
		error instanceof McpConnectionClosedError || error instanceof McpSessionExpiredError || error instanceof TypeError
	);
}

/** 调用 Exa 失败时的中文说明（阶段文档 A-5 的 5.2）。中止由调用方判断，不经过这里。导出给测试用。 */
export function describeFailure(error: unknown, timeoutSeconds: number): string {
	if (error instanceof McpTimeoutError) return `搜索超时（${timeoutSeconds} 秒）`;
	// 会话过期也是 HTTP 状态（404）。状态是 2xx 的 McpHttpError 是回应的格式不对，归到最后一类。
	if (error instanceof McpHttpError && error.status >= 300) {
		return `Exa 返回 HTTP ${error.status}${error.status === 429 ? "，可能是被限流了" : ""}`;
	}
	if (error instanceof McpError) return `Exa 报错：${firstLine(error.message)}`;
	if (error instanceof TypeError || error instanceof McpConnectionClosedError) {
		// Node 的 fetch 只说 fetch failed，具体原因（比如 ECONNREFUSED）在 cause 里。
		return `连不上 Exa：${errorReason(error.cause ?? error)}`;
	}
	return `搜索失败：${firstLine(errorReason(error))}`;
}

/**
 * 出错说明里放 Exa 给的文字：只取第一行，去掉首尾空白，超过 REMOTE_TEXT_MAX_CHARS 个字符时截断。
 * 这些文字来自远端，不限长的话可能把一大段原文带进出错说明。
 */
function firstLine(text: string): string {
	return clip(text.trim().split("\n", 1)[0]?.trim() ?? "", REMOTE_TEXT_MAX_CHARS);
}

/** 内容里的文字，按顺序用换行连起来。 */
function textOf(content: readonly LlmContent[]): string {
	return content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n");
}

/** 建 web_search 工具：经 exa 这个连接调用 Exa 的 web_search_exa，参数 objective 和 query 相同。 */
export function createWebSearchTool(exa: ExaConnection) {
	return defineTool({
		name: "web_search",
		description: DESCRIPTION,
		parameters: obj({
			query: str({ description: "What to search for", minLength: 1 }),
			num_results: opt(
				int({ description: `Number of results, 1 to 10 (default ${DEFAULT_RESULTS})`, minimum: 1, maximum: 10 }),
			),
		}),
		replay: "safe",
		execute: async ({ query, num_results }, _api, context) => {
			let result: CallToolResult;
			try {
				const args = { query, objective: query, numResults: num_results ?? DEFAULT_RESULTS };
				result = await exa.callTool("web_search_exa", args, context);
			} catch (error) {
				throw new Error(context.abortSignal?.aborted ? "已中止" : describeFailure(error, exa.timeoutSeconds));
			}
			const content = toLlmContent(result);
			const text = textOf(content);
			if (result.isError === true) throw new Error(`Exa 报错：${firstLine(text) || "没有说明原因"}`);
			// Exa 返回的内容原样交给模型；没给任何内容时说没有找到。结果条数按以 URL: 开头的行数。
			if (text.trim() === "" && content.every((item) => item.type === "text")) {
				return { output: [{ type: "text", text: "没有找到结果。" }], details: { results: 0 } };
			}
			const results = text.split("\n").filter((line) => line.startsWith("URL:")).length;
			return { output: content, details: { results } };
		},
	});
}
