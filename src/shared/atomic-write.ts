// 整份替换文件的写法：先写临时文件并落盘，再改名替换原文件。后端的 models.json、TGA.md、笔记文件和 CLI 的配置文件共用。
// 只用 Node 自带的模块，server/ 和 cli/ 都可以引入。
// 临时文件名是 <文件名>.<UUID>.tmp；进程在写入中途被强行结束时它会留下，后端启动时用 removeLeftoverTemps() 清理。
// 给的路径是符号链接时，写的是它指向的文件，链接保留（见 resolveTarget()）。
import { randomUUID } from "node:crypto";
import { open, readdir, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** 临时文件的名字：<文件名>.<UUID>.tmp。第一组是文件名。 */
const TEMP_NAME = /^(.+)\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;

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
 * 真正要替换的文件：path 是符号链接时，是它最终指向的文件。改名替换链接本身会把链接换成普通文件，
 * 原来指向的文件不再更新（比如用 dotfiles 管理的配置）。解析不了时（比如文件还不存在）用 path 本身。
 * npm 的 write-file-atomic 也这样做：先 realpath，失败时用原来的路径。
 */
async function resolveTarget(path: string): Promise<string> {
	return realpath(path).catch(() => path);
}

/**
 * 先写到目标文件旁边的临时文件并落盘，再改名替换目标文件：任何时候断电，原文件都是完整的。目标见 resolveTarget()。
 * 临时文件只有自己能读写（0600，Windows 上不起作用）。改名见 renameWithRetry()。失败时删掉临时文件，再把错误抛出去。
 */
export async function writeAtomically(
	path: string,
	text: string,
	beforeReplace?: () => Promise<number | undefined>,
): Promise<void> {
	const target = await resolveTarget(path);
	const temp = `${target}.${randomUUID()}.tmp`;
	try {
		const handle = await open(temp, "wx", 0o600);
		try {
			await handle.writeFile(text);
			// 后台整理在替换前复核目标，并保留原文件权限。新文件沿用 0600。
			const mode = await beforeReplace?.();
			if (mode !== undefined) await handle.chmod(mode);
			await handle.sync();
		} finally {
			await handle.close();
		}
		await renameWithRetry(temp, target);
	} catch (error) {
		await rm(temp, { force: true });
		throw error;
	}
}

/**
 * 删掉 path 上次没写完留下的临时文件：进程在 writeAtomically() 打开临时文件之后、改名之前被强行结束或断电时，
 * 临时文件留在原地，models.json 的是带密钥的完整副本，换了密钥以后旧密钥还在里面。
 * 只在拿到单实例锁以后调用，这时没有别的写入在进行。删掉的不记日志；删不掉的交给 log 记一行，不抛错，
 * 残留的临时文件不该让后端起不来（PostgreSQL 启动时清理临时文件也是这样）。
 * path 是符号链接时，临时文件写在它指向的文件旁边（resolveTarget()），也到那里去找。
 */
export async function removeLeftoverTemps(path: string, log: (line: string) => void): Promise<void> {
	const target = await resolveTarget(path);
	const dir = dirname(target);
	const name = basename(target);
	let entries: string[];
	try {
		entries = await readdir(dir);
	} catch (error) {
		log(`清理残留的临时文件时读不了 ${dir}（${(error as NodeJS.ErrnoException).code ?? "原因不明"}）`);
		return;
	}
	await removeMatching(dir, entries, (base) => base === name, log);
}

/**
 * 删掉目录 dir 里所有上次没写完的临时文件（不管是哪个文件的），不进子目录。用于里面有很多文件的目录，比如笔记的
 * memory/ 和它下面的 conversations/、attached/。目录不存在时什么也不做；其他规则和 removeLeftoverTemps() 一样。
 */
export async function removeLeftoverTempsIn(dir: string, log: (line: string) => void): Promise<void> {
	let entries: string[];
	try {
		entries = await readdir(dir);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ENOENT") log(`清理残留的临时文件时读不了 ${dir}（${code ?? "原因不明"}）`);
		return;
	}
	await removeMatching(dir, entries, () => true, log);
}

/** 删掉 entries 里是临时文件、而且原文件名满足 match 的那些；删不掉的记一行日志。 */
async function removeMatching(
	dir: string,
	entries: readonly string[],
	match: (base: string) => boolean,
	log: (line: string) => void,
): Promise<void> {
	for (const entry of entries) {
		const base = TEMP_NAME.exec(entry)?.[1];
		if (base === undefined || !match(base)) continue;
		try {
			await rm(join(dir, entry), { force: true });
		} catch (error) {
			log(`删不掉残留的临时文件 ${entry}（${(error as NodeJS.ErrnoException).code ?? "原因不明"}）`);
		}
	}
}
