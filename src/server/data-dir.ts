// 后端的数据目录：单实例锁和访问令牌（阶段 A-1 文档第 5、6.3、6.4 节）。
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { StartupError } from "./startup-error.ts";

/** 默认的数据目录：~/.tgagent/server（Windows 上是 C:\Users\<用户名>\.tgagent\server）。 */
export function defaultDataDir(): string {
	return join(homedir(), ".tgagent", "server");
}

/** SQLite 的 SQLITE_BUSY：锁被另一个连接占着。 */
const SQLITE_BUSY = 5;

/**
 * 持有锁的连接。连接被垃圾回收时会自动关闭、锁随之丢失，所以在释放之前一直放在这里，
 * 不依赖调用方是否保留着释放函数。
 */
const heldLocks = new Set<DatabaseSync>();

/**
 * 给数据目录加单实例锁，返回释放锁的函数（可以重复调用）。不释放就一直持有到进程退出。
 * 锁是 server.lock 这个 SQLite 文件上的排他锁：进程退出或被强行结束时，操作系统立即释放它，不会留下需要手动清理的锁。
 */
export function acquireLock(dataDir: string): () => void {
	const db = new DatabaseSync(join(dataDir, "server.lock"));
	try {
		db.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;");
	} catch (error) {
		db.close();
		if ((error as { errcode?: unknown }).errcode === SQLITE_BUSY) {
			throw new StartupError(`另一个后端正在使用这个数据目录：${dataDir}`);
		}
		throw error;
	}
	heldLocks.add(db);
	return () => {
		if (!heldLocks.delete(db)) return;
		db.close();
	};
}

/**
 * 读取访问令牌；文件不存在或为空时，生成 32 字节随机数写入。
 * 调用前必须已经拿到单实例锁，所以不会有两个后端同时生成令牌。
 */
export async function loadOrCreateToken(dataDir: string): Promise<string> {
	const path = join(dataDir, "token");
	try {
		const token = (await readFile(path, "utf8")).trim();
		if (token !== "") return token;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const token = randomBytes(32).toString("base64url");
	// 0o600 只在新建文件时生效，Windows 上不起作用，上云后在 Linux 上生效。
	await writeFile(path, token, { mode: 0o600 });
	return token;
}
