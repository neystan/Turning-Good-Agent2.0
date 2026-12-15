// 内置的 skill（规格 3.18）：两份手册本身能加载；后端启动时按仓库的版本写进 skill 文件夹，覆盖原来的，别的不碰。
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished } from "vitest";
import { BUILTIN_DIR, BUILTIN_SKILLS, writeBuiltinSkills } from "../src/server/skills/builtin.ts";
import { parseSkill, skillsDir, skillsSection } from "../src/server/skills/catalog.ts";
import { createWorker } from "./fixtures/test-client.ts";
import { startTestServer } from "./fixtures/test-server.ts";
import { answers, isIdle } from "./fixtures/view.ts";

/** 新建一个临时的数据目录，测试结束时删掉。 */
async function tempData(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "tga-builtin-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
	return dir;
}

/** 仓库里一本内置 skill 的 SKILL.md 的原文。 */
function repoSkill(name: string): Promise<string> {
	return readFile(join(BUILTIN_DIR, name, "SKILL.md"), "utf8");
}

/** 建指向文件夹的链接：Windows 上用目录联接，不用管理员权限。 */
function linkDir(target: string, path: string): Promise<void> {
	return symlink(target, path, process.platform === "win32" ? "junction" : "dir");
}

describe("两份内置的手册", () => {
	it("仓库里正好是这两个文件夹，各只有一个 SKILL.md", async () => {
		expect((await readdir(BUILTIN_DIR)).sort()).toEqual(["tga-skill-creator", "tga-skill-installer"]);
		for (const name of BUILTIN_SKILLS) expect(await readdir(join(BUILTIN_DIR, name))).toEqual(["SKILL.md"]);
	});

	it("能加载：名字和文件夹名一样，没有警告；说明没有超过 1024 个字符", async () => {
		for (const name of BUILTIN_SKILLS) {
			const result = parseSkill(name, await readFile(join(BUILTIN_DIR, name, "SKILL.md")), true);
			expect(result).toMatchObject({ kind: "skill", skill: { folder: name, name }, warnings: [] });
			if (result.kind !== "skill") continue;
			// 截断过的是 1024 个字符加"…"。
			expect([...result.skill.description].length).toBeLessThanOrEqual(1024);
		}
	});

	it("片段开头的说明提到的就是这两个名字", () => {
		const text = skillsSection({ skills: [], problems: [] }, "/workspace/skills");
		for (const name of BUILTIN_SKILLS) expect(text).toContain(`先读 ${name}`);
	});
});

describe("启动时写进 skill 文件夹", () => {
	it("没有 skill 文件夹时新建，内容和仓库里的一样，不记日志", async () => {
		const dataDir = await tempData();
		const logs: string[] = [];
		await writeBuiltinSkills(dataDir, (line) => logs.push(line));
		for (const name of BUILTIN_SKILLS) {
			expect(await readFile(join(skillsDir(dataDir), name, "SKILL.md"), "utf8")).toBe(await repoSkill(name));
		}
		expect(logs).toEqual([]);
	});

	it("覆盖原来的：改过的换回仓库的版本，多出来的文件删掉；别的 skill 和直接放的文件不动", async () => {
		const dataDir = await tempData();
		const root = skillsDir(dataDir);
		const creator = join(root, "tga-skill-creator");
		await mkdir(join(creator, "scripts"), { recursive: true });
		await writeFile(join(creator, "SKILL.md"), "改过的");
		await writeFile(join(creator, "scripts", "old.sh"), "echo old\n");
		await mkdir(join(root, "pdf"));
		await writeFile(join(root, "pdf", "SKILL.md"), "别人的");
		await writeFile(join(root, "notes.txt"), "直接放的");

		await writeBuiltinSkills(dataDir, () => {});
		expect(await readdir(creator)).toEqual(["SKILL.md"]);
		expect(await readFile(join(creator, "SKILL.md"), "utf8")).toBe(await repoSkill("tga-skill-creator"));
		expect(await readFile(join(root, "pdf", "SKILL.md"), "utf8")).toBe("别人的");
		expect(await readFile(join(root, "notes.txt"), "utf8")).toBe("直接放的");
		expect((await readdir(root)).sort()).toEqual(["notes.txt", "pdf", "tga-skill-creator", "tga-skill-installer"]);
	});

	it("被换成链接时只删链接，链接指向的东西还在；文件夹里面的链接也只删链接", async () => {
		const dataDir = await tempData();
		const root = skillsDir(dataDir);
		const outside = join(dataDir, "outside");
		await mkdir(outside);
		await writeFile(join(outside, "keep.txt"), "要留着");
		await mkdir(join(root, "tga-skill-creator"), { recursive: true });
		// installer 整个换成指向别处的链接；creator 还是文件夹，里面放一个指向同一处的链接。
		await linkDir(outside, join(root, "tga-skill-installer"));
		await linkDir(outside, join(root, "tga-skill-creator", "inner"));

		await writeBuiltinSkills(dataDir, () => {});
		expect(await readdir(outside)).toEqual(["keep.txt"]);
		expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("要留着");
		for (const name of BUILTIN_SKILLS) {
			const target = join(root, name);
			expect((await lstat(target)).isSymbolicLink()).toBe(false);
			expect(await readdir(target)).toEqual(["SKILL.md"]);
		}
	});

	it("skill 文件夹本身是链接时不写、不删，每个记一行日志；链接指向的地方原样不动", async () => {
		const dataDir = await tempData();
		const outside = join(dataDir, "outside");
		await mkdir(join(outside, "tga-skill-installer"), { recursive: true });
		await writeFile(join(outside, "tga-skill-installer", "keep.txt"), "要留着");
		await mkdir(join(dataDir, "workspace"));
		await linkDir(outside, skillsDir(dataDir));
		const logs: string[] = [];

		await writeBuiltinSkills(dataDir, (line) => logs.push(line));
		expect(logs).toEqual([
			"写不进内置的 skill tga-skill-installer：skill 文件夹是链接，不支持",
			"写不进内置的 skill tga-skill-creator：skill 文件夹是链接，不支持",
		]);
		expect(await readdir(outside)).toEqual(["tga-skill-installer"]);
		expect(await readdir(join(outside, "tga-skill-installer"))).toEqual(["keep.txt"]);
	});

	it("被换成文件时删掉它，照样写进去", async () => {
		const dataDir = await tempData();
		await mkdir(skillsDir(dataDir), { recursive: true });
		await writeFile(join(skillsDir(dataDir), "tga-skill-installer"), "是个文件");
		await writeBuiltinSkills(dataDir, () => {});
		const path = join(skillsDir(dataDir), "tga-skill-installer", "SKILL.md");
		expect(await readFile(path, "utf8")).toBe(await repoSkill("tga-skill-installer"));
	});

	it("写不进时每个记一行日志、不抛错；后端照常启动、照常回答", async () => {
		const { faux, connect, logs } = await startTestServer({
			prepare: async (dataDir) => {
				// skill 文件夹的位置被一个文件占着：两个都写不进，片段 skills 也读不了。
				await mkdir(join(dataDir, "workspace"));
				await writeFile(skillsDir(dataDir), "不是文件夹");
			},
		});
		expect(logs.filter((line) => line.startsWith("写不进内置的 skill"))).toEqual([
			expect.stringMatching(/^写不进内置的 skill tga-skill-installer：E[A-Z]+$/),
			expect.stringMatching(/^写不进内置的 skill tga-skill-creator：E[A-Z]+$/),
		]);

		faux.setResponses([fauxAssistantMessage("照常回答")]);
		const client = await connect();
		const worker = await createWorker(client);
		await client.request({ type: "watch", conversationId: worker });
		await client.request({ type: "submit", conversationId: worker, requestId: "r-1", text: "你好" });
		await client.waitFor(() => {
			const view = client.views.get(worker);
			return isIdle(view) && answers(view).at(-1)?.text === "照常回答" ? true : undefined;
		});
		// 片段 skills 读不了 skill 文件夹时抛错，pi-durable 报告一次 extension_error，回答照常。
		expect(logs.some((line) => line.startsWith("后台报告 extension_error"))).toBe(true);
	});
});
