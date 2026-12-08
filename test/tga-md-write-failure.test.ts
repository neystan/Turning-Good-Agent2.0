// 单独一个文件：这里把 node:fs/promises 的 rename 换成可以控制失败的版本，不影响其他测试文件。
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createEditTgaMdTool } from "../src/server/tga-md.ts";

/** 打开时，改名替换失败（模拟 Windows 上 TGA.md 被别的程序占着之类的情况）。 */
const failRename = vi.hoisted(() => ({ enabled: false }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		rename: async (...args: Parameters<typeof actual.rename>) => {
			if (failRename.enabled) throw Object.assign(new Error("模拟的改名失败"), { code: "EPERM" });
			return actual.rename(...args);
		},
	};
});

let dataDir: string;

beforeEach(async () => {
	dataDir = await mkdtemp(join(tmpdir(), "tga-md-write-failure-"));
});

afterEach(async () => {
	failRename.enabled = false;
	await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
});

it("改名替换失败：出错写明错误代号，删掉临时文件，原文件不变；之后还能正常修改", async () => {
	const path = join(dataDir, "TGA.md");
	const original = "## 用户\n称呼：小林\n";
	await writeFile(path, original);
	const tool = createEditTgaMdTool(dataDir);
	/** 直接调用 edit_tga_md，在"称呼：小林"后面加一行。 */
	const addLine = () =>
		tool.execute(
			{ edits: [{ oldText: "称呼：小林\n", newText: "称呼：小林\n喜欢简短的回答\n" }] },
			undefined as never,
			BACKGROUND_CONTEXT,
		);

	failRename.enabled = true;
	await expect(addLine()).rejects.toThrow(/^写不进 TGA.md（EPERM）$/);
	failRename.enabled = false;
	expect(await readdir(dataDir)).toEqual(["TGA.md"]);
	expect(await readFile(path, "utf8")).toBe(original);

	// 排队没有卡住：上一次失败了，下一次照常做。
	await addLine();
	expect(await readFile(path, "utf8")).toBe("## 用户\n称呼：小林\n喜欢简短的回答\n");
});
