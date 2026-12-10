// 数据目录里给人看、也让人手工改的文本文件（TGA.md、笔记文件）共用的读写细节：严格按 UTF-8 读，
// 去掉开头的 BOM、换行统一成 \n 以后再处理；写回时恢复原来的 BOM 和换行。
import { readFile } from "node:fs/promises";

const BOM = "\uFEFF";

/**
 * 严格的 UTF-8 解码器：遇到不合法的字节就抛错（错误代号 ERR_ENCODING_INVALID_ENCODED_DATA），不换成 U+FFFD；
 * 开头的 BOM 留在结果里，由 normalizeText() 去掉、restoreFormat() 写回。
 */
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * 读文件的原文，严格按 UTF-8 解码。文件不存在时为 undefined；其他错误照常抛出，包括没有权限、被换成了文件夹，
 * 以及不是合法的 UTF-8：宽松解码会把那些字节换成 U+FFFD，改写以后原文就丢了。
 */
export async function readRawText(path: string): Promise<string | undefined> {
	let bytes: Uint8Array;
	try {
		bytes = await readFile(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	return utf8.decode(bytes);
}

/** 换行统一成 \n：\r\n 和单独的 \r 都换成 \n，和 pi 的 edit 工具一样。 */
export function toLf(text: string): string {
	return text.replace(/\r\n?/g, "\n");
}

/** 原文去掉开头的 BOM，换行统一成 \n。 */
export function normalizeText(raw: string): string {
	return toLf(raw.startsWith(BOM) ? raw.slice(BOM.length) : raw);
}

/** 写回时恢复原文的 BOM 和换行：原文第一处换行是 \r\n，就把 \n 都换成 \r\n。原文为 undefined（新建）时用 \n，不带 BOM。 */
export function restoreFormat(text: string, raw: string | undefined): string {
	if (raw === undefined) return text;
	const lf = raw.indexOf("\n");
	const crlf = lf > 0 && raw[lf - 1] === "\r";
	return (raw.startsWith(BOM) ? BOM : "") + (crlf ? text.replaceAll("\n", "\r\n") : text);
}

/** 错误代号（比如 EACCES）；没有代号时用错误信息。 */
export function errorCode(error: unknown): string {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	if (typeof code === "string") return code;
	return error instanceof Error ? error.message : String(error);
}
