// 单独一个文件：这里把 node:fs/promises 的 rename 换成可以控制失败的版本，不影响其他测试文件。
import { mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { removeLeftoverTemps, writeAtomically } from "../src/shared/atomic-write.ts";

/** 接下来 failures 次改名替换失败，错误代号是 code；calls 是一共调用了几次。 */
const renames = vi.hoisted(() => ({ failures: 0, code: "EPERM", calls: 0 }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		rename: async (...args: Parameters<typeof actual.rename>) => {
			renames.calls++;
			if (renames.failures > 0) {
				renames.failures--;
				throw Object.assign(new Error("模拟的改名失败"), { code: renames.code });
			}
			return actual.rename(...args);
		},
	};
});

/** 测试进程真实的平台。 */
const PLATFORM = process.platform;

/** 把 process.platform 临时改成 value：重试只在 Windows 上做，测试在哪个平台上跑都要测到两种情况。 */
function setPlatform(value: NodeJS.Platform): void {
	Object.defineProperty(process, "platform", { value, configurable: true });
}

let dir: string;
let path: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "tga-atomic-write-"));
	path = join(dir, "TGA.md");
	await writeFile(path, "原来的内容\n");
	Object.assign(renames, { failures: 0, code: "EPERM", calls: 0 });
	setPlatform("win32");
});

afterEach(async () => {
	setPlatform(PLATFORM);
	await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

it.each(["EPERM", "EACCES", "EBUSY"])(
	"Windows 上改名先失败两次（%s）：稍等再试，第三次成功，不留临时文件",
	async (code) => {
		Object.assign(renames, { failures: 2, code });
		await writeAtomically(path, "新的内容\n");
		expect(renames.calls).toBe(3);
		expect(await readFile(path, "utf8")).toBe("新的内容\n");
		expect(await readdir(dir)).toEqual(["TGA.md"]);
	},
);

it("Windows 上改名一直失败：再试 10 次以后把错误抛出去，删掉临时文件，原文件不变", async () => {
	renames.failures = Number.POSITIVE_INFINITY;
	const started = performance.now();
	await expect(writeAtomically(path, "新的内容\n")).rejects.toMatchObject({ code: "EPERM" });
	expect(renames.calls).toBe(11);
	// 每次多等 10 毫秒：10 + 20 + …… + 100 = 550 毫秒。
	expect(performance.now() - started).toBeGreaterThanOrEqual(500);
	expect(await readFile(path, "utf8")).toBe("原来的内容\n");
	expect(await readdir(dir)).toEqual(["TGA.md"]);
});

it("别的错误不重试，直接抛出去", async () => {
	Object.assign(renames, { failures: 1, code: "EXDEV" });
	await expect(writeAtomically(path, "新的内容\n")).rejects.toMatchObject({ code: "EXDEV" });
	expect(renames.calls).toBe(1);
	expect(await readFile(path, "utf8")).toBe("原来的内容\n");
	expect(await readdir(dir)).toEqual(["TGA.md"]);
});

it("不是 Windows 时不重试：Linux 上替换正被打开的文件不会失败，EPERM 是真的没有权限", async () => {
	setPlatform("linux");
	Object.assign(renames, { failures: 1, code: "EPERM" });
	await expect(writeAtomically(path, "新的内容\n")).rejects.toMatchObject({ code: "EPERM" });
	expect(renames.calls).toBe(1);
});

it.runIf(PLATFORM === "win32")(
	"Windows 上目标文件正被打开着（比如别的对话在读）：改名先失败，关掉以后重试成功",
	async () => {
		const handle = await open(path, "r");
		const writing = writeAtomically(path, "新的内容\n");
		// 等到第一次改名失败、开始重试，再关掉。
		await vi.waitFor(() => expect(renames.calls).toBeGreaterThanOrEqual(2), { interval: 5 });
		await handle.close();
		await writing;
		expect(await readFile(path, "utf8")).toBe("新的内容\n");
		expect(await readdir(dir)).toEqual(["TGA.md"]);
	},
);

it("清理残留的临时文件：只删 <文件名>.<UUID>.tmp，名字相近的别的文件不动，不记日志", async () => {
	const leftovers = [
		"TGA.md.0f8fad5b-d9cb-469f-a165-70867728950e.tmp",
		"TGA.md.7c9e6679-7425-40de-944b-e07fc1f90ae7.tmp",
	];
	const kept = [
		"TGA.md",
		"TGA.md.tmp",
		"TGA.md.0f8fad5b-d9cb-469f-a165-70867728950e.tmp.bak",
		"XTGA.md.0f8fad5b-d9cb-469f-a165-70867728950e.tmp",
		"models.json.0f8fad5b-d9cb-469f-a165-70867728950e.tmp",
	];
	for (const name of [...leftovers, ...kept]) await writeFile(join(dir, name), "残留");
	const logs: string[] = [];
	await removeLeftoverTemps(path, (line) => logs.push(line));
	expect((await readdir(dir)).sort()).toEqual([...kept].sort());
	expect(logs).toEqual([]);
});

it("清理残留的临时文件：删不掉、读不了目录时记一行日志，不抛错", async () => {
	// 同名的文件夹 rm 删不掉（不带 recursive）。
	const stuck = "TGA.md.0f8fad5b-d9cb-469f-a165-70867728950e.tmp";
	await mkdir(join(dir, stuck));
	const logs: string[] = [];
	await removeLeftoverTemps(path, (line) => logs.push(line));
	expect(logs).toEqual([`删不掉残留的临时文件 ${stuck}（ERR_FS_EISDIR）`]);

	await removeLeftoverTemps(join(dir, "没有这个目录", "TGA.md"), (line) => logs.push(line));
	expect(logs[1]).toMatch(/^清理残留的临时文件时读不了 .+（ENOENT）$/);
});
