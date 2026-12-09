// 测试用的假 Exa：本机的最小 MCP 服务（streamable HTTP，回应都用 JSON），处理 initialize、通知、tools/call 和 DELETE，
// 记下收到的每个请求。mode 决定 tools/call 怎么回应，用来模拟会话过期、限流、协议错误、工具报错和不回应；
// 另有几个选项模拟连接时的问题（很慢、回错误、卡在 initialize 之后的通知）。
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { onTestFinished } from "vitest";

/**
 * tools/call 的回应方式：
 * - results：返回 EXA_RESULTS；
 * - empty：工具结果没有内容；
 * - tool-error：工具结果标着出错；
 * - protocol-error：JSON-RPC 错误；
 * - rate-limited：HTTP 429；
 * - expire-once：这一次回 404（会话过期），之后换成 results；
 * - expire-always：每次都回 404；
 * - drop-once：这一次不回应、直接断开连接（客户端看到网络错误），之后换成 results；
 * - silent：一直不回应，直到连接断开。
 */
export type ExaMode =
	| "results"
	| "empty"
	| "tool-error"
	| "protocol-error"
	| "rate-limited"
	| "expire-once"
	| "expire-always"
	| "drop-once"
	| "silent";

/** 假 Exa 收到的一个请求：HTTP 方法、JSON-RPC 方法（DELETE 时没有）、带的会话编号、参数。 */
export type ExaRequest = {
	readonly http: string;
	readonly method?: string;
	readonly session?: string;
	readonly params?: { readonly name?: string; readonly arguments?: unknown };
};

export type FakeExa = {
	/** MCP 的地址，交给 ExaConnection。 */
	readonly url: string;
	/** 收到的请求，按顺序。 */
	readonly requests: ExaRequest[];
	mode: ExaMode;
	/** initialize 晚这么多毫秒回应，模拟连接很慢。默认 0。 */
	connectDelayMs: number;
	/** initialize 回应的 HTTP 状态，默认 200。设成别的值时，下一次 initialize 回这个状态，之后恢复 200。 */
	initializeStatus: number;
	/** 为 true 时，收到 initialize 之后的 notifications/initialized 不回应，一直挂着直到连接断开。默认 false。 */
	holdInitialized: boolean;
	/** 设了时，tool-error 和 protocol-error 回应里说明的第一行换成它（用来测很长的说明）。默认不设。 */
	errorText: string | undefined;
};

/** 假 Exa 返回的搜索结果，格式照 Exa 的 web_search_exa：两条结果，用 --- 分开。 */
export const EXA_RESULTS = [
	"Title: 第一篇测试网页",
	"URL: https://example.org/first",
	"Published: 2026-11-01",
	"Author: N/A",
	"Highlights:",
	"第一篇网页里和查询相关的段落。",
	"",
	"---",
	"",
	"Title: 第二篇测试网页",
	"URL: https://example.org/second",
	"Published: N/A",
	"Author: N/A",
	"Highlights:",
	"第二篇网页里的段落。",
].join("\n");

/** 这几个请求的计数：initialize、tools/call、DELETE。 */
export function counts(exa: FakeExa): { initialize: number; calls: number; deletes: number } {
	return {
		initialize: exa.requests.filter((request) => request.method === "initialize").length,
		calls: exa.requests.filter((request) => request.method === "tools/call").length,
		deletes: exa.requests.filter((request) => request.http === "DELETE").length,
	};
}

/** 收到的 tools/call 的工具名和参数，按顺序。 */
export function toolCalls(exa: FakeExa): { readonly name?: string; readonly arguments?: unknown }[] {
	return exa.requests.flatMap((request) => (request.method === "tools/call" ? [request.params ?? {}] : []));
}

/** 写一个回应：状态码、JSON 内容（没有时不写正文），另加的响应头。 */
function reply(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void {
	if (body === undefined) {
		res.writeHead(status, headers);
		res.end();
		return;
	}
	res.writeHead(status, { "content-type": "application/json", ...headers });
	res.end(JSON.stringify(body));
}

/** 读完请求的正文。 */
async function readBody(req: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks).toString("utf8");
}

/** 启动假 Exa，测试结束时关闭（先断开所有连接，包括一直没回应的）。只能在测试函数里调用。 */
export async function startFakeExa(): Promise<FakeExa> {
	const requests: ExaRequest[] = [];
	/** 还有效的会话编号。 */
	const live = new Set<string>();
	let sessions = 0;

	/** 处理一个 JSON-RPC 消息。 */
	const handle = (
		res: ServerResponse,
		session: string | undefined,
		message: { id?: number; method?: string; params?: ExaRequest["params"] },
	) => {
		const { id, method } = message;
		if (method === "initialize" && exa.initializeStatus !== 200) {
			const status = exa.initializeStatus;
			exa.initializeStatus = 200;
			return reply(res, status, { error: "initialize 失败" });
		}
		if (method === "initialize") {
			const created = `s-${++sessions}`;
			live.add(created);
			const result = {
				protocolVersion: "2025-11-25",
				capabilities: { tools: {} },
				serverInfo: { name: "fake-exa", version: "1.0" },
			};
			const send = () => reply(res, 200, { jsonrpc: "2.0", id, result }, { "mcp-session-id": created });
			if (exa.connectDelayMs === 0) return send();
			const timer = setTimeout(send, exa.connectDelayMs);
			res.on("close", () => clearTimeout(timer));
			return;
		}
		if (method === "notifications/initialized" && exa.holdInitialized) return;
		// 通知（initialized、cancelled）没有 id，只回 202。
		if (id === undefined) return reply(res, 202);
		if (session === undefined || !live.has(session)) return reply(res, 404);
		if (method !== "tools/call") {
			return reply(res, 200, {
				jsonrpc: "2.0",
				id,
				error: { code: -32601, message: `Method not found: ${method}` },
			});
		}
		const result = (value: unknown) => reply(res, 200, { jsonrpc: "2.0", id, result: value });
		switch (exa.mode) {
			case "results":
				return result({ content: [{ type: "text", text: EXA_RESULTS }] });
			case "empty":
				return result({ content: [] });
			case "tool-error":
				return result({
					content: [{ type: "text", text: `${exa.errorText ?? "Search failed: quota exceeded"}\n详细信息` }],
					isError: true,
				});
			case "protocol-error":
				return reply(res, 200, {
					jsonrpc: "2.0",
					id,
					error: {
						code: -32602,
						message: `${exa.errorText ?? "Invalid params: objective is required"}\n详细信息`,
					},
				});
			case "rate-limited":
				return reply(res, 429, { error: "Too Many Requests" });
			case "expire-once":
				exa.mode = "results";
				live.delete(session);
				return reply(res, 404);
			case "expire-always":
				live.delete(session);
				return reply(res, 404);
			case "drop-once":
				exa.mode = "results";
				res.socket?.destroy();
				return;
			case "silent":
				return;
		}
	};

	const server = createServer(async (req, res) => {
		const session = req.headers["mcp-session-id"] as string | undefined;
		if (req.method === "DELETE") {
			requests.push({ http: "DELETE", session });
			if (session !== undefined) live.delete(session);
			return reply(res, 200);
		}
		// 不提供服务端推送用的 GET 流。
		if (req.method !== "POST") return reply(res, 405);
		const message = JSON.parse(await readBody(req));
		requests.push({ http: "POST", method: message.method, session, params: message.params });
		handle(res, session, message);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	const exa: FakeExa = {
		url: `http://127.0.0.1:${port}/mcp`,
		requests,
		mode: "results",
		connectDelayMs: 0,
		initializeStatus: 200,
		holdInitialized: false,
		errorText: undefined,
	};
	onTestFinished(async () => {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	});
	return exa;
}
