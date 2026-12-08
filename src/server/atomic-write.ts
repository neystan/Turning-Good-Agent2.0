// 整份替换文件的写法：先写临时文件并落盘，再改名替换原文件。models.json 和 TGA.md 共用。
import { randomUUID } from "node:crypto";
import { open, rename, rm } from "node:fs/promises";

/**
 * 先写到同一目录的临时文件并落盘，再改名替换原文件：任何时候断电，原文件都是完整的。
 * 临时文件只有自己能读写（0600，Windows 上不起作用）。失败时删掉临时文件，再把错误抛出去。
 */
export async function writeAtomically(path: string, text: string): Promise<void> {
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		const handle = await open(temp, "wx", 0o600);
		try {
			await handle.writeFile(text);
			await handle.sync();
		} finally {
			await handle.close();
		}
		await rename(temp, path);
	} catch (error) {
		await rm(temp, { force: true });
		throw error;
	}
}
