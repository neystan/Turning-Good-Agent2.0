// web_fetch 工具：读取一个网页，返回正文的 Markdown（阶段文档 A-5 的 5.4 到 5.8）。
// 先按网址规则检查（address.ts），再自己下载（download.ts），按内容类型处理（HTML 经 extract.ts 提取正文）；
// 下载失败、提取不到正文或是 PDF 时改用 Jina Reader；正文过长时只返回开头，全文存到工作文件夹的 web/ 里。
import { inspect } from "node:util";
import type { JsonValue } from "@earendil-works/chord";
import type { Context } from "@earendil-works/chord/context";
import { defineTool, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { type AddressRule, checkUrl, isBlockedAddress } from "./address.ts";
import {
	createDownloader,
	DownloadError,
	type Downloaded,
	decodeText,
	type Resolver,
	systemResolver,
} from "./download.ts";
import { type Article, extractArticle } from "./extract.ts";

/** 只给测试用的参数：地址规则、DNS 解析、Jina Reader 的地址和下载超时。tga serve 不传，全用默认值；它们不是配置项。 */
export type WebFetchOptions = {
	readonly isBlocked?: AddressRule;
	readonly resolve?: Resolver;
	/** 网址接在它后面就是 Jina Reader 的请求地址，默认 https://r.jina.ai/。 */
	readonly jinaBase?: string;
	readonly timeoutMs?: number;
};

const JINA_BASE = "https://r.jina.ai/";
const TIMEOUT_MS = 30_000;
/** 正文的上限：超过任一项就只返回开头，全文存成文件。 */
const BODY_MAX_BYTES = 50 * 1024;
const BODY_MAX_LINES = 2000;
/** 提取到的正文文字少于这么多个字符时，多半是靠脚本显示的页面，改用 Jina 再试。 */
const MIN_TEXT_LENGTH = 100;
/**
 * 标题最多这么多个字符（按码点算），超出的部分换成"…"。标题来自网页（Readability 还会采用 og:title 等元数据），
 * 不限长的话能把结果撑过输出上限，被 pi-durable 再截一次，正文末尾就丢了。
 */
const TITLE_MAX_CHARS = 200;

const DESCRIPTION = [
	"Read a web page and return its main content as Markdown.",
	"Only public http and https URLs are allowed; localhost and private network addresses are rejected.",
	"Pages that need JavaScript to render, and PDFs, are read through Jina Reader.",
	"If the content is longer than about 50 KB or 2000 lines, only the beginning is returned and the full text is saved to a file in the workspace;",
	"the result says where, so you can continue with the read tool.",
].join(" ");

/** 读到的网页：标题、正文（Markdown 或原样的文字）、结果里写的网址（自己下载时是最终网址，经 Jina 时是原网址）和读取方式。 */
type Page = {
	readonly title: string | undefined;
	readonly body: string;
	readonly url: string;
	readonly via: "direct" | "jina";
};

/** 自己处理的结果：读到的网页；或者要改用 Jina 的原因，提取到的正文太短时一并带上它，Jina 也失败时返回它。 */
type Handled = { readonly page: Page } | { readonly jina: string; readonly page?: Page };

/**
 * 建 web_fetch 工具。下载器（自己的连接池）在这里建一次，所有对话共用。log 写后端日志：正文提取出错时记一行。
 */
export function createWebFetchTool(options: WebFetchOptions = {}, log: (line: string) => void = () => {}) {
	const isBlocked = options.isBlocked ?? isBlockedAddress;
	const jinaBase = options.jinaBase ?? JINA_BASE;
	const downloader = createDownloader({
		isBlocked,
		resolve: options.resolve ?? systemResolver,
		timeoutMs: options.timeoutMs ?? TIMEOUT_MS,
	});

	/**
	 * 读一个网页：先自己下载和处理；下载失败（可以改用 Jina 的那些）、提取不到正文（包括提取时出错）、提取到的正文太短
	 * 或是 PDF 时，改用 Jina Reader。网址或地址被拒绝、网页不存在、太大、开发者中止时直接报错，不发给 Jina。
	 * onExtractError 收到提取时抛出的异常，用来记日志。
	 */
	async function readPage(
		url: URL,
		signal: AbortSignal | undefined,
		onExtractError: (error: unknown) => void,
	): Promise<Page> {
		let reason: string;
		let own: Page | undefined;
		try {
			const handled = handle(await downloader.get(url, signal), onExtractError);
			if (!("jina" in handled)) return handled.page;
			reason = handled.jina;
			own = handled.page;
		} catch (error) {
			if (!(error instanceof DownloadError) || !error.fallback) throw error;
			reason = error.message;
		}
		try {
			return await readWithJina(url, signal);
		} catch (error) {
			if (signal?.aborted) throw error;
			if (own !== undefined) return own;
			throw new Error(`直接读取失败：${reason}；改用 Jina Reader 也失败：${jinaReason(error)}`);
		}
	}

	/** 经 Jina Reader 读取：走同一套受检查的下载。返回的文字按 UTF-8 解码，原样作为正文；标题取第一行 Title: 后面的部分。 */
	async function readWithJina(url: URL, signal: AbortSignal | undefined): Promise<Page> {
		const downloaded = await downloader.get(new URL(`${jinaBase}${url.href}`), signal);
		const body = decodeText(downloaded.body, "utf-8", false);
		const first = body.split("\n", 1)[0] ?? "";
		const title = first.startsWith("Title: ") ? first.slice("Title: ".length).trim() || undefined : undefined;
		return { title, body, url: url.href, via: "jina" };
	}

	return defineTool({
		name: "web_fetch",
		description: DESCRIPTION,
		parameters: obj({ url: str({ description: "The http or https URL of the page", minLength: 1 }) }),
		replay: "safe",
		// 比正文的上限大：加上开头几行和外部内容提示以后，Harness 不会再截一次。
		outputLimits: { maxBytes: 64 * 1024, maxLines: 2100 },
		execute: async ({ url }, api, context) => {
			/** 提取正文出错时记一行日志：写任务编号和错误，不写网址（网址算对话内容，日志里不放）。 */
			const onExtractError = (error: unknown) =>
				log(`web_fetch（任务 ${api.taskId}）提取正文出错，改用 Jina Reader：${inspect(error)}`);
			return finish(await readPage(checkUrl(url, isBlocked), context.abortSignal, onExtractError), api, context);
		},
	});
}

/**
 * 按内容类型处理自己下载到的网页（类型见阶段文档 A-5 的 5.6）。图片、音频、视频和不支持的类型抛错。
 * onExtractError 收到提取正文时抛出的异常。
 */
function handle(downloaded: Downloaded, onExtractError: (error: unknown) => void): Handled {
	const { type, body, charset } = downloaded;
	const url = downloaded.url.href;
	if (type === "" || type === "text/html" || type === "application/xhtml+xml") {
		const article = extractOrNothing(decodeText(body, charset, true), url, onExtractError);
		if (article === undefined) return { jina: "没有提取到正文" };
		const page: Page = { title: article.title, body: article.markdown, url, via: "direct" };
		return article.textLength < MIN_TEXT_LENGTH ? { jina: "提取到的正文太短", page } : { page };
	}
	if (isTextType(type)) {
		return { page: { title: undefined, body: decodeText(body, charset, false), url, via: "direct" } };
	}
	if (type === "application/pdf") return { jina: "PDF 要经 Jina Reader 读取" };
	if (/^(image|audio|video)\//.test(type)) throw new Error(`不支持读取图片、音频和视频（${type}）`);
	throw new Error(`不支持的内容类型（${type}）`);
}

/**
 * 提取正文。提取时抛出的任何异常（比如解析库的内部错误）都当作没有提取到正文：返回 undefined，
 * 由调用方改用 Jina Reader，异常交给 onError 记日志。网页本身下载到了，不该因为提取库出错就让这次调用失败。
 */
function extractOrNothing(html: string, url: string, onError: (error: unknown) => void): Article | undefined {
	try {
		return extractArticle(html, url);
	} catch (error) {
		onError(error);
		return undefined;
	}
}

/** 解码后原样作为正文的类型：text/*（HTML 已在前面处理）、JSON、XML，以及 +json、+xml 结尾的类型。 */
function isTextType(type: string): boolean {
	return (
		type.startsWith("text/") ||
		type === "application/json" ||
		type === "application/xml" ||
		/^application\/[\w.-]+\+(json|xml)$/.test(type)
	);
}

/** Jina 失败的原因；返回 429 时说明可能超过了限额。 */
function jinaReason(error: unknown): string {
	if (error instanceof DownloadError && error.status === 429) {
		return "Jina Reader 返回 HTTP 429，可能超过了每分钟 20 次的限额";
	}
	return (error as Error).message;
}

/**
 * 把读到的网页写成结果：开头几行（标题、网址、经 Jina 读取、截断说明），空一行，再接正文。
 * 正文过长时只放开头，全文经这次调用的执行环境写到 web/<任务编号>-<主机名>.md：第一行"来源：<网址>"，空一行，第三行起是全文。
 * 换行统一成 \n，去掉正文末尾的空白；标题里的空白（包括换行）合成一个空格，太长时截断（clipTitle）。
 */
async function finish(page: Page, api: ToolExecutionApi, context: Context): Promise<ToolExecutionResult> {
	const body = page.body.replace(/\r\n?/g, "\n").trimEnd();
	const title = clipTitle(page.title?.replace(/\s+/g, " ").trim() || undefined);
	const head = truncate(body);
	const details: { [key: string]: JsonValue } = { url: page.url, via: page.via, truncated: head !== undefined };
	if (title !== undefined) details.title = title;
	const lines = [
		...(title === undefined ? [] : [`标题：${title}`]),
		`网址：${page.url}`,
		...(page.via === "jina" ? ["经 Jina Reader 读取。"] : []),
	];
	if (head !== undefined) {
		const file = `web/${api.taskId}-${new URL(page.url).hostname.replace(/[^a-zA-Z0-9.-]/g, "-")}.md`;
		const failure = await save(api, file, `来源：${page.url}\n\n${body}\n`, context);
		if (failure === undefined) details.file = file;
		const where =
			failure === undefined
				? `全文在工作文件夹的 ${file}，用 read 从第 ${head.keptLines + 3} 行接着读。`
				: `全文没能保存：${failure}`;
		lines.push(`内容较长，下面只有正文的开头（共 ${head.totalLines} 行）。${where}`);
	}
	return { output: [{ type: "text", text: `${lines.join("\n")}\n\n${head?.text ?? body}` }], details };
}

/** 标题超过 TITLE_MAX_CHARS 个字符（按码点算，不把 emoji 从中间截开）时，只留前面这么多，末尾加"…"。 */
function clipTitle(title: string | undefined): string | undefined {
	if (title === undefined) return undefined;
	const chars = [...title];
	return chars.length <= TITLE_MAX_CHARS ? title : `${chars.slice(0, TITLE_MAX_CHARS).join("")}…`;
}

/** 经执行环境写全文文件，相对路径从工作文件夹算起，上级文件夹自动建好。成功时返回 undefined，失败时返回原因。 */
async function save(
	api: ToolExecutionApi,
	file: string,
	content: string,
	context: Context,
): Promise<string | undefined> {
	if (api.env === undefined) return "没有执行环境";
	const written = await api.env.writeFile(file, content, context);
	return written.ok ? undefined : written.error.message;
}

/**
 * 正文超过 50 KB（按 UTF-8）或 2000 行时，只保留开头：前 2000 行以内、50 KB 以内，在行尾截断；
 * 第一行就超过 50 KB 时，在这一行里按字符截断。返回保留的文字、完整保留的行数和总行数；不用截断时返回 undefined。
 */
function truncate(body: string): { text: string; keptLines: number; totalLines: number } | undefined {
	const lines = body.split("\n");
	if (lines.length <= BODY_MAX_LINES && Buffer.byteLength(body) <= BODY_MAX_BYTES) return undefined;
	let bytes = 0;
	let kept = 0;
	for (const line of lines.slice(0, BODY_MAX_LINES)) {
		const size = Buffer.byteLength(line) + (kept > 0 ? 1 : 0);
		if (bytes + size > BODY_MAX_BYTES) break;
		bytes += size;
		kept++;
	}
	const text = kept > 0 ? lines.slice(0, kept).join("\n") : cutToBytes(lines[0] ?? "", BODY_MAX_BYTES);
	return { text, keptLines: kept, totalLines: lines.length };
}

/** 按字符截断，使 UTF-8 长度不超过 max，不把一个字符从中间截开。 */
function cutToBytes(text: string, max: number): string {
	let bytes = 0;
	let end = 0;
	for (const char of text) {
		bytes += Buffer.byteLength(char);
		if (bytes > max) break;
		end += char.length;
	}
	return text.slice(0, end);
}
