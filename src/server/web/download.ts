// 网页工具的受检查下载：连接时检查实际要连的 IP、重定向时重新检查网址、整体超时、大小上限、解压和按字符集解码。
// 只用 node:http 和 node:https：Node 自带的 fetch 不能指定 DNS 解析函数（阶段文档 A-5 的 5.5）。
import type { LookupAddress } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import { pipeline, type Readable } from "node:stream";
import zlib from "node:zlib";
import { type AddressRule, checkUrl } from "./address.ts";
import { errorReason } from "./error-reason.ts";

/** DNS 解析：把主机名解析成全部地址。真实的是系统的 dns.lookup；测试时换成固定的映射。 */
export type Resolver = (hostname: string) => Promise<readonly LookupAddress[]>;

/** 系统的 DNS 解析，取全部地址。 */
export const systemResolver: Resolver = (hostname) => dnsLookup(hostname, { all: true });

/** 正文解压后的上限。 */
const MAX_BYTES = 5 * 1024 * 1024;
/** 最多跟随几次重定向。 */
const MAX_REDIRECTS = 10;
/** 带 Location 时跟随的重定向状态码。 */
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** 请求头：User-Agent 前面像浏览器、后面标明是 TGA；Accept 照 OpenCode 优先要 Markdown，有的文档站会直接给。不带 cookie。 */
const HEADERS = {
	"User-Agent": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; TGA/1.0",
	Accept: "text/markdown;q=1.0, text/x-markdown;q=0.9, text/plain;q=0.8, text/html;q=0.7, */*;q=0.1",
	"Accept-Encoding": "gzip, deflate, br",
};

/**
 * 下载失败。fallback 表示能不能改用 Jina Reader 再试：连不上、超时、HTTP 状态不对这类可以；
 * 网址或地址被拒绝、网页不存在、太大、重定向太多、开发者中止不行。status 是出错时的 HTTP 状态码。
 */
export class DownloadError extends Error {
	readonly fallback: boolean;
	readonly status: number | undefined;

	constructor(message: string, fallback: boolean, status?: number) {
		super(message);
		this.fallback = fallback;
		this.status = status;
	}
}

/** 下载到的网页：最终网址（重定向以后）、内容类型（分号前的部分，小写；没写时为空字符串）、响应头里的字符集、解压后的正文。 */
export type Downloaded = {
	readonly url: URL;
	readonly type: string;
	readonly charset: string | undefined;
	readonly body: Buffer;
};

/** 下载器的规则：地址规则、DNS 解析和整个下载（包括重定向）的超时。 */
export type DownloaderOptions = {
	readonly isBlocked: AddressRule;
	readonly resolve: Resolver;
	readonly timeoutMs: number;
};

/** 下载器：用只给网页工具用的连接池下载网页。 */
export type Downloader = {
	/**
	 * 下载已经按网址规则检查过的 url：跟随重定向（每次重新检查网址），返回 2xx 的响应；其他情况抛出 DownloadError。
	 * signal 是开发者中止回答的信号。
	 */
	get(url: URL, signal: AbortSignal | undefined): Promise<Downloaded>;
};

/**
 * 建一个下载器。它有自己的 http、https 连接池，不和其他请求共用连接；池里每个连接建立时都经过 lookup：
 * 解析出的地址只要有一个被拦，就拒绝这次连接，防止域名先解析到公网、连接时再解析到内网（DNS 重绑定）。
 * 网址里直接写的 IP 不经过 lookup，已在 checkUrl 里检查。不开 keep-alive，每次请求都新建连接。
 */
export function createDownloader(options: DownloaderOptions): Downloader {
	// 连接池建立每个连接前调用：解析主机名，地址里有一个被拦就报错，否则按 Node 要的形式交回地址。
	const lookup: LookupFunction = (hostname, lookupOptions, callback) => {
		options.resolve(hostname).then(
			(addresses) => {
				const blocked = addresses.find((entry) => options.isBlocked(entry.address));
				const [first] = addresses;
				if (blocked !== undefined) {
					callback(new DownloadError(`${hostname} 解析到内网地址 ${blocked.address}，不允许访问`, false), "", 0);
				} else if (first === undefined) {
					callback(new Error(`${hostname} 没有解析到地址`), "", 0);
				} else if (lookupOptions.all) {
					callback(null, [...addresses]);
				} else {
					callback(null, first.address, first.family);
				}
			},
			(error: Error) => callback(error, "", 0),
		);
	};
	const agents = { http: new http.Agent({ lookup }), https: new https.Agent({ lookup }) };

	/** 发一次 GET，等到响应头；不跟随重定向。 */
	function request(url: URL, signal: AbortSignal): Promise<IncomingMessage> {
		return new Promise((resolve, reject) => {
			const secure = url.protocol === "https:";
			const agent = secure ? agents.https : agents.http;
			const req = (secure ? https : http).get(url, { agent, headers: HEADERS, signal }, resolve);
			req.on("error", reject);
		});
	}

	return {
		async get(start, signal) {
			const timeout = AbortSignal.timeout(options.timeoutMs);
			const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
			/** 把中止、超时和其他错误换成 DownloadError；已经是 DownloadError 的原样返回。 */
			const fail = (error: unknown, prefix: string): DownloadError => {
				if (error instanceof DownloadError) return error;
				if (signal?.aborted) return new DownloadError("已中止", false);
				if (timeout.aborted) return new DownloadError(`下载超时（${options.timeoutMs / 1000} 秒）`, true);
				return new DownloadError(`${prefix}：${errorReason(error)}`, true);
			};
			let url = start;
			for (let redirects = 0; ; redirects++) {
				let response: IncomingMessage;
				try {
					response = await request(url, combined);
				} catch (error) {
					throw fail(error, "连不上");
				}
				const status = response.statusCode ?? 0;
				const location = response.headers.location;
				if (REDIRECTS.has(status) && location !== undefined) {
					response.resume();
					if (redirects === MAX_REDIRECTS) throw new DownloadError(`重定向超过 ${MAX_REDIRECTS} 次`, false);
					url = redirectTarget(location, url, options.isBlocked);
					continue;
				}
				if (status === 404 || status === 410) {
					response.resume();
					throw new DownloadError(`网页不存在（HTTP ${status}）`, false, status);
				}
				if (status < 200 || status >= 300) {
					response.resume();
					throw new DownloadError(`HTTP ${status}`, true, status);
				}
				try {
					const body = await readBody(response);
					return { url, ...parseContentType(response.headers["content-type"]), body };
				} catch (error) {
					throw fail(error, "读取网页内容失败");
				}
			}
		},
	};
}

/**
 * 重定向的目标：按当前网址算出新网址，再按网址规则检查。不允许时抛出不能改用 Jina 的 DownloadError。
 * 出错说明不带 Location 的原文，只写目标的主机名：Location 由网站随意写，可以是一段指令，也可以有十几 KB。
 * 主机名里不能有空格等字符，写不进一句话。目标没有主机名时（比如 file: 网址）只写原因。
 */
function redirectTarget(location: string, base: URL, isBlocked: AddressRule): URL {
	let target: URL;
	try {
		target = new URL(location, base);
	} catch {
		throw new DownloadError("重定向的网址无效", false);
	}
	try {
		return checkUrl(target.href, isBlocked);
	} catch (error) {
		const where = target.hostname === "" ? "重定向被拒绝" : `重定向到 ${target.hostname}`;
		throw new DownloadError(`${where}：${(error as Error).message}`, false);
	}
}

/**
 * 读出正文：按 Content-Encoding 解压（gzip、deflate、br；没写或写 identity 时原样使用），解压后超过 5 MB 就停止。
 * Content-Length 已经超过 5 MB 时不读正文。
 */
async function readBody(response: IncomingMessage): Promise<Buffer> {
	const tooLarge = () => new DownloadError(`网页超过 ${MAX_BYTES / 1024 / 1024} MB`, false);
	if (Number(response.headers["content-length"]) > MAX_BYTES) {
		response.destroy();
		throw tooLarge();
	}
	const encoding = (response.headers["content-encoding"] ?? "").trim().toLowerCase();
	const decompressor =
		encoding === "gzip" || encoding === "x-gzip"
			? zlib.createGunzip()
			: encoding === "deflate"
				? zlib.createInflate()
				: encoding === "br"
					? zlib.createBrotliDecompress()
					: undefined;
	if (decompressor === undefined && encoding !== "" && encoding !== "identity") {
		response.destroy();
		throw new DownloadError(`不支持的压缩格式 ${encoding}`, true);
	}
	// pipeline 出错时把两头都销毁，错误从下面的 for await 抛出；回调里不用再处理。
	const stream: Readable = decompressor === undefined ? response : pipeline(response, decompressor, () => {});
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of stream) {
		size += (chunk as Buffer).length;
		if (size > MAX_BYTES) {
			stream.destroy();
			response.destroy();
			throw tooLarge();
		}
		chunks.push(chunk as Buffer);
	}
	return Buffer.concat(chunks);
}

/** Content-Type 的类型（分号前的部分，小写）和 charset 参数（小写，去掉引号）。没写时类型为空字符串。 */
function parseContentType(header: string | undefined): { type: string; charset: string | undefined } {
	const [type = "", ...parameters] = (header ?? "").split(";");
	let charset: string | undefined;
	for (const parameter of parameters) {
		const at = parameter.indexOf("=");
		if (at > 0 && parameter.slice(0, at).trim().toLowerCase() === "charset") {
			charset = parameter
				.slice(at + 1)
				.trim()
				.replace(/^"(.*)"$/, "$1")
				.toLowerCase();
		}
	}
	return { type: type.trim().toLowerCase(), charset };
}

/**
 * 把正文解码成文字。字符集依次取：开头的 BOM、charset（响应头里的）、只对 HTML 取前 1024 个字节里 <meta> 写的字符集；
 * 都没有，或者 TextDecoder 不认识时按 UTF-8。BOM 最先看，和浏览器一致（WHATWG 编码标准的解码算法）：
 * 响应头写错了字符集、正文带 BOM 时，按 BOM 才能正确解码。解不了的字节换成替换字符，不报错。
 */
export function decodeText(body: Buffer, charset: string | undefined, html: boolean): string {
	const label = bomCharset(body) ?? charset ?? (html ? metaCharset(body) : undefined) ?? "utf-8";
	return decoderFor(label).decode(body);
}

/** 按字符集名建解码器；TextDecoder 不认识这个名字时用 UTF-8。 */
function decoderFor(label: string) {
	try {
		return new TextDecoder(label);
	} catch {
		return new TextDecoder("utf-8");
	}
}

/** 开头的 BOM 对应的字符集；没有 BOM 时为 undefined。 */
function bomCharset(body: Buffer): string | undefined {
	if (body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) return "utf-8";
	if (body[0] === 0xff && body[1] === 0xfe) return "utf-16le";
	if (body[0] === 0xfe && body[1] === 0xff) return "utf-16be";
	return undefined;
}

/** 前 1024 个字节里 <meta charset="…"> 或 <meta http-equiv="Content-Type" content="…; charset=…"> 写的字符集。 */
function metaCharset(body: Buffer): string | undefined {
	const head = body.subarray(0, 1024).toString("latin1");
	return /<meta[^>]*?charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(head)?.[1]?.toLowerCase();
}
