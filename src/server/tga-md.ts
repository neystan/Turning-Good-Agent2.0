// TGA.md：所有对话共用的一份 Markdown 文件，写着用户是谁、TGA 是谁和做事的规矩（DECISIONS 2026-12-08）。
// 这里管它的路径、读取，以及系统提示片段 tga_md 的内容。
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** 片段 tga_md 开头的说明，后面空一行接全文。 */
const TGA_MD_LEAD =
	"下面是 TGA.md 的全文。它是所有对话共用的一份 Markdown 文件，写着用户是谁、你是谁和做事的规矩；要修改，用 edit_tga_md 工具。";

/** TGA.md 的路径：在数据目录里，--data 换了数据目录，它也跟着换。 */
export function tgaMdPath(dataDir: string): string {
	return join(dataDir, "TGA.md");
}

/**
 * 读 TGA.md：去掉开头的 BOM，换行统一成 \n（和 pi 的 edit 工具一样，单独的 \r 也算换行）。
 * 文件不存在时当作空的；其他错误（没有权限、被换成了文件夹等）照常抛出。
 */
export async function readTgaMd(dataDir: string): Promise<string> {
	let raw: string;
	try {
		raw = await readFile(tgaMdPath(dataDir), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
		throw error;
	}
	return (raw.startsWith("﻿") ? raw.slice(1) : raw).replace(/\r\n?/g, "\n");
}

/**
 * 片段 tga_md 的内容：一行说明、空一行，再接全文（去掉末尾的空白）。只有空白时返回 undefined，不放这个片段。
 * 不限长度：手工写得再长，也整份放进去。
 */
export function tgaMdSection(text: string): string | undefined {
	const body = text.trimEnd();
	return body === "" ? undefined : `${TGA_MD_LEAD}\n\n${body}`;
}
