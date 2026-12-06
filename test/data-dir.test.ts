import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireLock, loadOrCreateToken } from "../src/server/data-dir.ts";
import { StartupError } from "../src/server/startup-error.ts";

let dataDir: string;

beforeEach(async () => {
	dataDir = await mkdtemp(join(tmpdir(), "tga-data-dir-"));
});

afterEach(async () => {
	await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
});

describe("单实例锁", () => {
	it("锁被占着时再加锁失败，释放后可以再加", () => {
		const release = acquireLock(dataDir);
		let error: unknown;
		try {
			acquireLock(dataDir);
		} catch (e) {
			error = e;
		}
		expect(error).toBeInstanceOf(StartupError);
		expect((error as Error).message).toBe(`另一个后端正在使用这个数据目录：${dataDir}`);

		release();
		release(); // 重复释放不报错
		acquireLock(dataDir)();
	});

	it("不同的数据目录互不影响", async () => {
		const other = await mkdtemp(join(tmpdir(), "tga-data-dir-"));
		const releaseA = acquireLock(dataDir);
		const releaseB = acquireLock(other);
		releaseA();
		releaseB();
		await rm(other, { recursive: true, force: true, maxRetries: 3 });
	});
});

describe("令牌", () => {
	it("第一次生成 32 字节的随机令牌，之后沿用同一个", async () => {
		const token = await loadOrCreateToken(dataDir);
		expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(await readFile(join(dataDir, "token"), "utf8")).toBe(token);
		expect(await loadOrCreateToken(dataDir)).toBe(token);
	});

	it("读取时去掉首尾空白", async () => {
		await writeFile(join(dataDir, "token"), "  test-token-abc\r\n");
		expect(await loadOrCreateToken(dataDir)).toBe("test-token-abc");
	});

	it("文件为空时重新生成", async () => {
		await writeFile(join(dataDir, "token"), " \n");
		const token = await loadOrCreateToken(dataDir);
		expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(await readFile(join(dataDir, "token"), "utf8")).toBe(token);
	});
});
