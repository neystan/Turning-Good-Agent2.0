// 后端读取含有密钥的 JSON 配置。错误只报告位置和原因，不带文件内容。
import { readFile } from "node:fs/promises";

/** 读文件或检查配置的结果，失败时带上问题列表。 */
export type Checked<T> = { ok: true; value: T } | { ok: false; problems: string[] };

/**
 * 严格的 UTF-8 解码器：遇到不合法的字节就抛错，不换成 U+FFFD。宽松解码的话，文件照样能读，
 * /model add 整份写回时，那些字节（比如用 GBK 写的 name）就被永久换成了乱码。
 * 开头的 BOM（Windows 上有些编辑器保存 UTF-8 文件时会加，JSON.parse 不接受）解码时直接去掉。
 */
const utf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * 读取文件，严格按 UTF-8 解码，再解析 JSON。读不了时只说原因的代号（比如 EACCES）；不是合法的 UTF-8 时要求存成 UTF-8。
 * 可选的配置文件可以指定缺失时的内容，其他读取错误照常报告。
 * 不把 JSON.parse 的报错原文写进问题：原文可能带着出错位置附近的文字，也就可能带着密钥。
 */
export async function readJson(path: string, whenMissing?: unknown): Promise<Checked<unknown>> {
	let bytes: Uint8Array;
	try {
		bytes = await readFile(path);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" && whenMissing !== undefined) return { ok: true, value: whenMissing };
		return {
			ok: false,
			problems: [code === "ENOENT" ? "找不到这个文件" : `读不了这个文件（${code ?? "原因不明"}）`],
		};
	}
	let text: string;
	try {
		text = utf8.decode(bytes);
	} catch {
		return { ok: false, problems: ["不是 UTF-8 编码，要存成 UTF-8"] };
	}
	try {
		return { ok: true, value: JSON.parse(text) };
	} catch (error) {
		// 只取报错里的行号和列号。
		const position = /\(line (\d+) column (\d+)\)/.exec((error as Error).message);
		return {
			ok: false,
			problems: [position ? `不是合法的 JSON（第 ${position[1]} 行第 ${position[2]} 列附近）` : "不是合法的 JSON"],
		};
	}
}
