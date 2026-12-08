// 整份替换文件的写法：先写临时文件并落盘，再改名替换原文件。models.json 和 TGA.md 共用。
import { randomUUID } from "node:crypto";
import { open, rename, rm } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

/** Windows 上改名替换遇到这些错误时稍等再试：多半是别的进程（或后端自己读文件时）正好打开着源文件或目标文件。 */
const RETRY_CODES: ReadonlySet<string> = new Set(["EPERM", "EACCES", "EBUSY"]);

/** 改名替换失败后最多再试这么多次。第 n 次重试前等 10n 毫秒（10、20……100），合计最多多等 0.55 秒。 */
const RENAME_RETRIES = 10;

/**
 * 改名替换。Windows 上，源文件或目标文件正被别的句柄打开时，改名会失败（EPERM 等），对方关掉以后就好了：
 * 这时稍等再试，最多再试 RENAME_RETRIES 次（Git for Windows 的 mingw_rename、VS Code 的 renameWithRetry 也这样做）。
 * 按次数算、不按时间：后端被同步任务占住时计时器等不到，按时间算可能一次都没重试就超时。其他平台、其他错误照旧直接抛出。
 */
async function renameWithRetry(from: string, to: string): Promise<void> {
	for (let attempt = 1; ; attempt++) {
		try {
			await rename(from, to);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code ?? "";
			if (process.platform !== "win32" || !RETRY_CODES.has(code) || attempt > RENAME_RETRIES) throw error;
			await sleep(10 * attempt);
		}
	}
}

/**
 * 先写到同一目录的临时文件并落盘，再改名替换原文件：任何时候断电，原文件都是完整的。
 * 临时文件只有自己能读写（0600，Windows 上不起作用）。改名见 renameWithRetry()。失败时删掉临时文件，再把错误抛出去。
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
		await renameWithRetry(temp, path);
	} catch (error) {
		await rm(temp, { force: true });
		throw error;
	}
}
