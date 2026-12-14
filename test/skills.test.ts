// skill 的目录（规格 3.18）：读 SKILL.md 开头那段、看 skill 文件夹、缓存、日志，以及片段 skills 的文字。
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { chmod, mkdir, mkdtemp, open, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { byCodePoint, parseSkill, Skills, skillsDir, skillsSection } from "../src/server/skills/catalog.ts";

/**
 * 打开 SKILL.md 的次数：把 open 换成照常打开、只多记一次数的函数，用来看缓存起没起作用。
 * failNext 大于 0 时，接下来这么多次打开失败（EIO），模拟一时读不了。
 */
const opened = vi.hoisted(() => ({ count: 0, failNext: 0 }));
/**
 * 模拟"看过以后、打开之前被调包"：lstat 这里面的路径时，换成看对应的另一个路径（一个普通文件），
 * 后端以为还是普通文件，接着去打开真的那个。
 */
const swaps = vi.hoisted(() => new Map<string, string>());
/** readdir 的结果倒过来，看目录是不是自己排的序，不靠文件系统给的先后。 */
const listing = vi.hoisted(() => ({ reverse: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		open: (...args: Parameters<typeof actual.open>) => {
			opened.count++;
			if (opened.failNext > 0) {
				opened.failNext--;
				return Promise.reject(Object.assign(new Error("模拟的读错误"), { code: "EIO" }));
			}
			return actual.open(...args);
		},
		lstat: (path: string, ...rest: unknown[]) => actual.lstat(swaps.get(path) ?? path, ...(rest as [])),
		readdir: async (...args: Parameters<typeof actual.readdir>) => {
			const entries = (await actual.readdir(...args)) as unknown[];
			return listing.reverse ? [...entries].reverse() : entries;
		},
	};
});

const encoder = new TextEncoder();

/** 按 UTF-8 编成字节，交给 parseSkill()；complete 默认是读全了的。 */
function parse(text: string, folder = "pdf", complete = true) {
	return parseSkill(folder, encoder.encode(text), complete);
}

/** 拼几段字节。 */
function bytes(...parts: (string | number[])[]): Uint8Array {
	return Uint8Array.from(parts.flatMap((part) => (typeof part === "string" ? [...encoder.encode(part)] : part)));
}

/** 新建一个临时的数据目录，测试结束时删掉。 */
async function tempData(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "tga-skills-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
	return dir;
}

/** 在数据目录的 skill 文件夹里写一本：<folder>/SKILL.md，返回它的路径。 */
async function writeSkill(dataDir: string, folder: string, content: string | Uint8Array): Promise<string> {
	const dir = join(skillsDir(dataDir), folder);
	await mkdir(dir, { recursive: true });
	const path = join(dir, "SKILL.md");
	await writeFile(path, content);
	return path;
}

/** 一本合法的 SKILL.md 的内容。 */
function skillText(name: string, description: string, body = "# 做法\n\n照着做。\n"): string {
	return `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}`;
}

/** 这台机器上能不能不用管理员权限建指向文件的符号链接（Windows 没开开发者模式时不能）。 */
async function canLinkFiles(): Promise<boolean> {
	const dir = await mkdtemp(join(tmpdir(), "tga-link-"));
	try {
		await writeFile(join(dir, "target"), "");
		await symlink(join(dir, "target"), join(dir, "link"), "file");
		return true;
	} catch {
		return false;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

const fileLinks = await canLinkFiles();

/** 能不能用改权限的办法造一个读不了的文件：Windows 上不行，root 怎么都读得了。 */
const canDenyRead = process.platform !== "win32" && process.getuid?.() !== 0;

describe("读 SKILL.md 开头那段", () => {
	it("合法的：用开头那段的 name 和 description，没有警告；其他字段不看", () => {
		expect(parse(`${skillText("pdf", "处理 PDF。用户提到 PDF 时用。")}license: MIT\n`)).toEqual({
			kind: "skill",
			skill: { folder: "pdf", name: "pdf", description: "处理 PDF。用户提到 PDF 时用。" },
			warnings: [],
		});
		const extra = "---\nname: pdf\ndescription: 处理 PDF\nlicense: MIT\nmetadata:\n  author: someone\n---\n";
		expect(parse(extra)).toMatchObject({ kind: "skill", skill: { name: "pdf", description: "处理 PDF" } });
	});

	it("开头可以有 BOM，换行可以是 \\r\\n，两行 --- 后面可以有空格", () => {
		const text = "\uFEFF--- \r\nname: pdf\r\ndescription: 处理 PDF\r\n---\t \r\n正文";
		expect(parse(text)).toEqual({
			kind: "skill",
			skill: { folder: "pdf", name: "pdf", description: "处理 PDF" },
			warnings: [],
		});
	});

	it("名字：没写、不是一段文字时用文件夹名；不合规范、和文件夹名不一样照样加载，只记警告", () => {
		expect(parse("---\ndescription: 写周报\n---\n", "weekly")).toEqual({
			kind: "skill",
			skill: { folder: "weekly", name: "weekly", description: "写周报" },
			warnings: ["没写 name，用文件夹名"],
		});
		for (const declared of ["42", "''", "[a, b]"]) {
			expect(parse(`---\nname: ${declared}\ndescription: 写周报\n---\n`, "weekly")).toEqual({
				kind: "skill",
				skill: { folder: "weekly", name: "weekly", description: "写周报" },
				warnings: ["name 不是一段文字，用文件夹名"],
			});
		}
		const rule = "name 不合规范（规范：小写字母、数字和连字符，最多 64 个字符）";
		expect(parse("---\nname: My Tool\ndescription: d\n---\n", "my-tool")).toEqual({
			kind: "skill",
			skill: { folder: "my-tool", name: "My Tool", description: "d" },
			warnings: [rule, "name 和文件夹名不一样"],
		});
		for (const name of ["写周报", "-pdf", "pdf-", "pdf--x", "PDF"]) {
			expect(parse(`---\nname: ${name}\ndescription: d\n---\n`, name)).toMatchObject({
				kind: "skill",
				skill: { name },
				warnings: [rule],
			});
		}
		expect(parse("---\nname: weekly-report\ndescription: d\n---\n", "weekly")).toMatchObject({
			skill: { name: "weekly-report" },
			warnings: ["name 和文件夹名不一样"],
		});
	});

	it("名字和说明都合成一行、去掉控制字符；说明超过 1024 个字符截断加省略号，名字超过 64 个字符截断", () => {
		const block = parse('---\nname: pdf\ndescription: |\n  第一行\n  第二行\n\n  第三行\t结束\nsecond: "x"\n---\n');
		expect(block).toMatchObject({ skill: { description: "第一行 第二行 第三行 结束" } });
		const control = parse('---\nname: "p\\adf"\ndescription: "响\\a铃 \\x1b[31m红"\n---\n', "p df");
		expect(control).toMatchObject({ skill: { name: "p df", description: "响 铃 [31m红" } });

		// 上限写死，不用产品代码的常量：常量改错了，测试跟着变就测不出来。
		const long = parse(`---\nname: ${"a".repeat(70)}\ndescription: ${"说".repeat(1029)}\n---\n`);
		expect(long).toMatchObject({
			kind: "skill",
			skill: { name: "a".repeat(64), description: `${"说".repeat(1024)}…` },
		});
		// 按码点数：emoji 算一个字。
		const emoji = parse(`---\nname: pdf\ndescription: ${"😀".repeat(1024)}\n---\n`);
		expect(emoji).toMatchObject({ skill: { description: "😀".repeat(1024) } });
	});

	it("名字的警告：超过 64 个字符的不合规范；和文件夹名比的是合成一行、截过以后的名字", () => {
		const rule = "name 不合规范（规范：小写字母、数字和连字符，最多 64 个字符）";
		const long = "a".repeat(65);
		expect(parse(`---\nname: ${long}\ndescription: d\n---\n`, "a".repeat(64))).toEqual({
			kind: "skill",
			skill: { folder: "a".repeat(64), name: "a".repeat(64), description: "d" },
			warnings: [rule],
		});
		expect(parse('---\nname: "  pdf  "\ndescription: d\n---\n', "pdf")).toEqual({
			kind: "skill",
			skill: { folder: "pdf", name: "pdf", description: "d" },
			warnings: [rule],
		});
	});

	it("YAML 的警告不打印出来（比如认不出的标签），照样加载", () => {
		const warned = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
		onTestFinished(() => warned.mockRestore());
		expect(parse("---\nname: pdf\ndescription: !weird 处理 PDF\n---\n")).toMatchObject({
			kind: "skill",
			skill: { description: "处理 PDF" },
		});
		expect(warned).not.toHaveBeenCalled();
	});

	it("找不到用 --- 包起来的一段：第一行不是 ---、没有结束的那一行、空文件", () => {
		const reason = "SKILL.md 开头没有用 --- 包起来的一段";
		for (const text of [
			"# PDF\n---\nname: pdf\ndescription: d\n---\n",
			"\n---\nname: pdf\ndescription: d\n---\n",
			"----\nname: pdf\ndescription: d\n----\n",
			"---\nname: pdf\ndescription: d\n",
			"---\nname: pdf\ndescription: d\n--- 结束\n",
			"",
		]) {
			expect(parse(text)).toEqual({ kind: "problem", reason });
		}
	});

	it("只读了文件的前一部分时，没读完的最后一行不算结束", () => {
		const text = "---\nname: pdf\ndescription: d\n---";
		expect(parse(text, "pdf", true)).toMatchObject({ kind: "skill" });
		expect(parse(text, "pdf", false)).toEqual({ kind: "problem", reason: "SKILL.md 开头没有用 --- 包起来的一段" });
		expect(parse(`${text}\n`, "pdf", false)).toMatchObject({ kind: "skill" });
	});

	it("开头那段不是 UTF-8 时不加载；正文里有不合法的字节不影响", () => {
		const head = "---\nname: pdf\ndescription: ";
		expect(parseSkill("pdf", bytes(head, [0xff, 0xfe], "\n---\n"), true)).toEqual({
			kind: "problem",
			reason: "开头那段不是 UTF-8 编码",
		});
		expect(parseSkill("pdf", bytes(head, "处理 PDF\n---\n正文", [0xff, 0xfe]), true)).toMatchObject({
			kind: "skill",
			skill: { description: "处理 PDF" },
		});
	});

	it("开头那段不是合法的 YAML：写明是 SKILL.md 的第几行，不带文件的内容", () => {
		const result = parse("---\nname: pdf\ndescription: 用 sk-secret-123: 登录\n---\n");
		expect(result).toEqual({ kind: "problem", reason: "开头那段不是合法的 YAML（第 3 行）" });
		const duplicate = parse("---\nname: pdf\ndescription: a\ndescription: b\n---\n");
		expect(duplicate).toEqual({ kind: "problem", reason: "开头那段不是合法的 YAML（第 4 行）" });
	});

	it("没有 description、是空的或者不是一段文字、开头那段不是键值对时不加载", () => {
		for (const text of [
			"---\nname: pdf\n---\n",
			'---\nname: pdf\ndescription: "  "\n---\n',
			"---\nname: pdf\ndescription: 42\n---\n",
			"---\nname: pdf\ndescription:\n  - a\n---\n",
			"---\n- name: pdf\n- description: d\n---\n",
			"---\n---\n",
		]) {
			expect(parse(text)).toEqual({ kind: "problem", reason: "开头那段没有 description" });
		}
	});
});

describe("看 skill 文件夹", () => {
	it("文件夹不存在时没有 skill，也不记日志", async () => {
		const logs: string[] = [];
		const skills = new Skills(await tempData(), (line) => logs.push(line));
		expect(await skills.catalog()).toEqual({ skills: [], problems: [] });
		expect(logs).toEqual([]);
	});

	it("只看下一层：按文件夹名排序；. 开头的跳过，直接放的文件不管；没有 SKILL.md、SKILL.md 是文件夹的列进没加载上", async () => {
		const dataDir = await tempData();
		await writeSkill(dataDir, "weekly", skillText("weekly", "写周报"));
		await writeSkill(dataDir, "pdf", skillText("pdf", "处理 PDF"));
		await writeSkill(dataDir, ".hidden", skillText("hidden", "不该出现"));
		await writeSkill(dataDir, join("group", "inner"), skillText("inner", "下两层的不找"));
		await mkdir(join(skillsDir(dataDir), "empty"));
		await mkdir(join(skillsDir(dataDir), "folder-skill", "SKILL.md"), { recursive: true });
		await writeFile(join(skillsDir(dataDir), "README.md"), "不是 skill");
		const logs: string[] = [];
		const skills = new Skills(dataDir, (line) => logs.push(line));
		const expected = {
			skills: [
				{ folder: "pdf", name: "pdf", description: "处理 PDF" },
				{ folder: "weekly", name: "weekly", description: "写周报" },
			],
			problems: [
				{ folder: "empty", reason: "里面没有 SKILL.md" },
				{ folder: "folder-skill", reason: "SKILL.md 不是普通文件" },
				{ folder: "group", reason: "里面没有 SKILL.md" },
			],
		};

		expect(await skills.catalog()).toEqual(expected);
		// 文件系统给的先后倒过来，结果一样：顺序是自己排的。
		listing.reverse = true;
		onTestFinished(() => {
			listing.reverse = false;
		});
		expect(await skills.catalog()).toEqual(expected);
		expect(logs).toEqual([
			"skill 文件夹 empty 没能加载：里面没有 SKILL.md",
			"skill 文件夹 folder-skill 没能加载：SKILL.md 不是普通文件",
			"skill 文件夹 group 没能加载：里面没有 SKILL.md",
		]);
	});

	it("名字一样的两本都列出来，靠文件夹区分", async () => {
		const dataDir = await tempData();
		await writeSkill(dataDir, "pdf", skillText("pdf", "第一本"));
		await writeSkill(dataDir, "pdf-copy", skillText("pdf", "第二本"));
		const { skills } = await new Skills(dataDir, () => {}).catalog();
		expect(skills).toEqual([
			{ folder: "pdf", name: "pdf", description: "第一本" },
			{ folder: "pdf-copy", name: "pdf", description: "第二本" },
		]);
	});

	it("文件夹是链接的不加载，也不跟着去读链接指向的地方", async () => {
		const dataDir = await tempData();
		const outside = join(dataDir, "outside");
		await mkdir(outside);
		await writeFile(join(outside, "SKILL.md"), skillText("secret", "sk-secret-in-data-dir"));
		await mkdir(skillsDir(dataDir), { recursive: true });
		await symlink(outside, join(skillsDir(dataDir), "linked"), process.platform === "win32" ? "junction" : "dir");
		expect(await new Skills(dataDir, () => {}).catalog()).toEqual({
			skills: [],
			problems: [{ folder: "linked", reason: "是链接，不支持" }],
		});
	});

	it.runIf(fileLinks)("SKILL.md 是链接的不加载，也不跟着去读", async () => {
		const dataDir = await tempData();
		const secret = join(dataDir, "secret.md");
		await writeFile(secret, skillText("secret", "sk-secret-in-data-dir"));
		await mkdir(join(skillsDir(dataDir), "pdf"), { recursive: true });
		await symlink(secret, join(skillsDir(dataDir), "pdf", "SKILL.md"), "file");
		expect(await new Skills(dataDir, () => {}).catalog()).toEqual({
			skills: [],
			problems: [{ folder: "pdf", reason: "SKILL.md 是链接，不支持" }],
		});
	});

	it.runIf(canDenyRead)("读不了 SKILL.md 时写错误代号", async () => {
		const dataDir = await tempData();
		const path = await writeSkill(dataDir, "pdf", skillText("pdf", "处理 PDF"));
		await chmod(path, 0o000);
		expect(await new Skills(dataDir, () => {}).catalog()).toEqual({
			skills: [],
			problems: [{ folder: "pdf", reason: "读不了 SKILL.md（EACCES）" }],
		});
	});

	it("skill 文件夹本身是链接时抛错，不跟着去列链接指向的地方", async () => {
		const dataDir = await tempData();
		const outside = join(dataDir, "outside");
		await mkdir(join(outside, "secret-folder"), { recursive: true });
		await writeFile(join(outside, "secret-folder", "SKILL.md"), skillText("secret", "sk-secret-in-data-dir"));
		await mkdir(join(dataDir, "workspace"));
		await symlink(outside, skillsDir(dataDir), process.platform === "win32" ? "junction" : "dir");
		await expect(new Skills(dataDir, () => {}).catalog()).rejects.toThrow("skill 文件夹是链接，不支持");
	});

	it("读不了 skill 文件夹本身时抛错（不存在除外）", async () => {
		const dataDir = await tempData();
		await mkdir(join(dataDir, "workspace"));
		await writeFile(skillsDir(dataDir), "不是文件夹");
		await expect(new Skills(dataDir, () => {}).catalog()).rejects.toThrow();
	});

	it.runIf(canDenyRead)("看不了文件夹里面时也写错误代号", async () => {
		const dataDir = await tempData();
		await writeSkill(dataDir, "pdf", skillText("pdf", "处理 PDF"));
		const folder = join(skillsDir(dataDir), "pdf");
		await chmod(folder, 0o000);
		try {
			expect(await new Skills(dataDir, () => {}).catalog()).toEqual({
				skills: [],
				problems: [{ folder: "pdf", reason: "读不了 SKILL.md（EACCES）" }],
			});
		} finally {
			// 放开权限，测试结束时才删得掉。
			await chmod(folder, 0o755);
		}
	});

	it.runIf(process.platform !== "win32" && fileLinks)(
		"看过以后、打开之前被换成链接：打开时也不跟着链接走（O_NOFOLLOW）",
		async () => {
			const dataDir = await tempData();
			const secret = join(dataDir, "secret.md");
			await writeFile(secret, skillText("secret", "sk-secret-in-data-dir"));
			await mkdir(join(skillsDir(dataDir), "pdf"), { recursive: true });
			const path = join(skillsDir(dataDir), "pdf", "SKILL.md");
			await symlink(secret, path, "file");
			swaps.set(path, secret);
			onTestFinished(() => {
				swaps.delete(path);
			});
			expect(await new Skills(dataDir, () => {}).catalog()).toEqual({
				skills: [],
				problems: [{ folder: "pdf", reason: "读不了 SKILL.md（ELOOP）" }],
			});
		},
	);

	it.runIf(process.platform !== "win32")("看过以后、打开之前被换成文件夹：打开以后再查一次", async () => {
		const dataDir = await tempData();
		const standIn = join(dataDir, "stand-in.md");
		await writeFile(standIn, skillText("pdf", "处理 PDF"));
		const path = join(skillsDir(dataDir), "pdf", "SKILL.md");
		await mkdir(path, { recursive: true });
		swaps.set(path, standIn);
		onTestFinished(() => {
			swaps.delete(path);
		});
		expect(await new Skills(dataDir, () => {}).catalog()).toEqual({
			skills: [],
			problems: [{ folder: "pdf", reason: "SKILL.md 不是普通文件" }],
		});
	});

	it.runIf(process.platform !== "win32")(
		"看过以后、打开之前被换成命名管道：打开不等写入方（O_NONBLOCK），查出不是普通文件",
		async () => {
			const dataDir = await tempData();
			const standIn = join(dataDir, "stand-in.md");
			await writeFile(standIn, skillText("pdf", "处理 PDF"));
			await mkdir(join(skillsDir(dataDir), "pdf"), { recursive: true });
			const path = join(skillsDir(dataDir), "pdf", "SKILL.md");
			execFileSync("mkfifo", [path]);
			swaps.set(path, standIn);
			onTestFinished(async () => {
				swaps.delete(path);
				// 打开要是卡住了（没带 O_NONBLOCK），以写的方式打开一次放它过去，测试进程才退得掉。
				await open(path, constants.O_WRONLY | constants.O_NONBLOCK).then(
					(writer) => writer.close(),
					() => {},
				);
			});
			expect(await new Skills(dataDir, () => {}).catalog()).toEqual({
				skills: [],
				problems: [{ folder: "pdf", reason: "SKILL.md 不是普通文件" }],
			});
		},
		3000,
	);

	it("正好 64 KiB、最后一行就是结束的 ---（后面没有换行）：读全了，照样加载", async () => {
		const dataDir = await tempData();
		const head = "---\nname: exact\ndescription: d\nnote: ";
		const tail = "\n---";
		const text = `${head}${"x".repeat(65536 - head.length - tail.length)}${tail}`;
		expect(Buffer.byteLength(text)).toBe(65536);
		await writeSkill(dataDir, "exact", text);
		expect(await new Skills(dataDir, () => {}).catalog()).toEqual({
			skills: [{ folder: "exact", name: "exact", description: "d" }],
			problems: [],
		});
	});

	it("SKILL.md 很长时只读开头 64 KiB：开头那段在里面就照样加载，在外面就不加载", async () => {
		const dataDir = await tempData();
		const filler = "照着做。\n".repeat(Math.ceil(65536 / 10));
		await writeSkill(dataDir, "long-body", skillText("long-body", "正文很长", filler));
		await writeSkill(
			dataDir,
			"long-head",
			`---\nname: long-head\ndescription: d\nnote: |\n  ${filler.replaceAll("\n", "\n  ")}\n---\n`,
		);
		expect(await new Skills(dataDir, () => {}).catalog()).toEqual({
			skills: [{ folder: "long-body", name: "long-body", description: "正文很长" }],
			problems: [{ folder: "long-head", reason: "SKILL.md 开头没有用 --- 包起来的一段" }],
		});
	});

	it("缓存：SKILL.md 没变时不重读；改了、删了再建以后重读", async () => {
		const dataDir = await tempData();
		const path = await writeSkill(dataDir, "pdf", skillText("pdf", "处理 PDF"));
		const skills = new Skills(dataDir, () => {});
		opened.count = 0;
		await skills.catalog();
		expect(opened.count).toBe(1);
		await skills.catalog();
		await skills.catalog();
		expect(opened.count).toBe(1);

		await writeFile(path, skillText("pdf", "处理 PDF，也能填表"));
		expect((await skills.catalog()).skills[0]?.description).toBe("处理 PDF，也能填表");
		expect(opened.count).toBe(2);

		await rm(join(skillsDir(dataDir), "pdf"), { recursive: true });
		expect((await skills.catalog()).skills).toEqual([]);
		await writeSkill(dataDir, "pdf", skillText("pdf", "处理 PDF"));
		expect((await skills.catalog()).skills).toEqual([{ folder: "pdf", name: "pdf", description: "处理 PDF" }]);
		expect(opened.count).toBe(3);
	});

	it("缓存：一时打不开的不记进缓存，文件没变下次也再试；读成了以后照常用缓存；同样的日志只记一行", async () => {
		const dataDir = await tempData();
		await writeSkill(dataDir, "pdf", skillText("pdf", "处理 PDF"));
		const logs: string[] = [];
		const skills = new Skills(dataDir, (line) => logs.push(line));
		const failed = { skills: [], problems: [{ folder: "pdf", reason: "读不了 SKILL.md（EIO）" }] };
		opened.count = 0;
		opened.failNext = 2;
		onTestFinished(() => {
			opened.failNext = 0;
		});
		expect(await skills.catalog()).toEqual(failed);
		expect(await skills.catalog()).toEqual(failed);
		expect(logs).toEqual(["skill 文件夹 pdf 没能加载：读不了 SKILL.md（EIO）"]);
		const loaded = { skills: [{ folder: "pdf", name: "pdf", description: "处理 PDF" }], problems: [] };
		expect(await skills.catalog()).toEqual(loaded);
		expect(opened.count).toBe(3);
		expect(await skills.catalog()).toEqual(loaded);
		expect(opened.count).toBe(3);
	});

	it("缓存：内容换了、大小和修改时间都没变，也重读（看改属性的时间）", async () => {
		const dataDir = await tempData();
		const path = await writeSkill(dataDir, "pdf", skillText("pdf", "aaa"));
		// 修改时间定在整秒，两次写完都设成它，只剩改属性的时间不一样。
		const second = 1_700_000_000;
		await utimes(path, second, second);
		const skills = new Skills(dataDir, () => {});
		expect((await skills.catalog()).skills[0]?.description).toBe("aaa");
		await writeFile(path, skillText("pdf", "bbb"));
		await utimes(path, second, second);
		expect((await skills.catalog()).skills[0]?.description).toBe("bbb");
	});

	it("日志：同样的情况只记一次；修好以后不记，再坏了、换了原因再记；警告也只记一次", async () => {
		const dataDir = await tempData();
		const path = await writeSkill(dataDir, "pdf", "---\nname: pdf\n---\n");
		await writeSkill(dataDir, "Tool", skillText("Tool", "名字不合规范"));
		const logs: string[] = [];
		const skills = new Skills(dataDir, (line) => logs.push(line));
		const missing = "skill 文件夹 pdf 没能加载：开头那段没有 description";
		const warning = "skill 文件夹 Tool：name 不合规范（规范：小写字母、数字和连字符，最多 64 个字符），照样加载";

		await skills.catalog();
		await skills.catalog();
		expect(logs).toEqual([warning, missing]);

		await writeFile(path, skillText("pdf", "处理 PDF"));
		await skills.catalog();
		expect(logs).toEqual([warning, missing]);

		await writeFile(path, "---\nname: pdf\n---\n");
		await skills.catalog();
		await writeFile(path, "# 没有开头那段\n");
		await skills.catalog();
		expect(logs).toEqual([
			warning,
			missing,
			missing,
			"skill 文件夹 pdf 没能加载：SKILL.md 开头没有用 --- 包起来的一段",
		]);

		// 删掉的文件夹忘掉：再建一个一样坏的，还会记。
		await rm(join(skillsDir(dataDir), "Tool"), { recursive: true });
		await skills.catalog();
		await writeSkill(dataDir, "Tool", skillText("Tool", "名字不合规范"));
		await skills.catalog();
		expect(logs.filter((line) => line === warning)).toHaveLength(2);
	});
});

describe("片段 skills 的文字", () => {
	const lead = [
		"skill 是针对某类任务的操作手册。/workspace/skills/ 下每个文件夹是一个 skill，里面的 SKILL.md 开头写着名字和说明，下面是做法，有的还带脚本、参考资料和模板。任务和下面某个 skill 的说明对得上时，先用 read 读它的 SKILL.md，再照着做：手册里的相对路径从 SKILL.md 所在的文件夹算起，调用工具时写成绝对路径；脚本用 bash 运行，产出写到工作文件夹，不要写进 skill 的文件夹。",
		"只在用户要求时装、写、改、删 skill：装网上的，先读 tga-skill-installer；写新的、改或删已有的，先读 tga-skill-creator。用户没提时，不要自己建 skill，也不要提议建。装、写、改、删了 skill，都在回复里告诉用户。tga-skill-installer 和 tga-skill-creator 是内置的，每次启动都会换回原样，不要改它们。",
	].join("\n");

	it("有 skill 时：开头的说明，每本两行（名字和 SKILL.md 的路径，下一行写说明），没加载上的在最后", () => {
		const text = skillsSection(
			{
				skills: [
					{ folder: "pdf", name: "pdf", description: "处理 PDF。" },
					{ folder: "weekly", name: "写周报", description: "按我的格式写周报。" },
				],
				problems: [{ folder: "broken", reason: "开头那段没有 description" }],
			},
			"/workspace/skills",
		);
		expect(text).toBe(
			[
				lead,
				"",
				"现在有这些 skill：",
				"- pdf（/workspace/skills/pdf/SKILL.md）",
				"  处理 PDF。",
				"- 写周报（/workspace/skills/weekly/SKILL.md）",
				"  按我的格式写周报。",
				"",
				"这些文件夹没能加载成 skill：",
				"- broken：开头那段没有 description",
			].join("\n"),
		);
	});

	it("一本都没有时写\u201c现在还没有 skill。\u201d；本机模式的路径照传进来的写", () => {
		const text = skillsSection({ skills: [], problems: [] }, "C:/data/workspace/skills");
		expect(text).toBe(`${lead.replace("/workspace/skills/", "C:/data/workspace/skills/")}\n\n现在还没有 skill。`);
	});

	it("文件夹名按码点排序（emoji 排在 U+FFFF 后面）", () => {
		expect(["b", "😀", "ab", "\uffff", "a"].sort(byCodePoint)).toEqual(["a", "ab", "b", "\uffff", "😀"]);
	});
});
