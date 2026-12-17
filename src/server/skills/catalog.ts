// skill（DECISIONS 2026-12-12"skill（B-9）"，规格 3.18）：工作文件夹旁边的 skills/ 下每个文件夹是一本操作手册，
// 格式是 Agent Skills 的 SKILL.md。这里管看这个文件夹、读每本手册开头那段（只用 name 和 description）、按文件夹缓存、
// 记日志，以及系统提示片段 skills 的文字。手册的正文、脚本和别的文件由模型自己用 read、bash 去读、去跑，后端不碰。
import { constants, type Dirent, type Stats } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { parse, YAMLParseError } from "yaml";
import { charCount, clip, collapseSpaces } from "../../shared/text.ts";
import { errorCode, toLf } from "../text-file.ts";

/** 开头那段只在 SKILL.md 的前这么多字节里找，正文不读：正文再长也照样加载，后端也不会被一个大文件拖慢。 */
export const HEAD_BYTES = 64 * 1024;

/** 说明最多这么多个字符（按码点数，规范的上限），超过的截断。 */
export const MAX_DESCRIPTION = 1024;

/** 名字最多这么多个字符（按码点数，规范的上限），超过的截断。 */
export const MAX_NAME = 64;

/** 规范要求的名字：小写字母、数字和连字符，不以连字符开头或结尾，不连着两个连字符。 */
const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** 严格的 UTF-8 解码器：开头那段里有不合法的字节就抛错，不换成 U+FFFD。 */
const utf8 = new TextDecoder("utf-8", { fatal: true });

/** 打开 SKILL.md 时不跟随链接（Linux 上有这个标志；Windows 上没有，只靠打开之前的 lstat）。 */
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

/**
 * 打开 SKILL.md 时不等待（Linux 上有这个标志；Windows 上没有，按 0 算），对普通文件没有影响。看过以后、打开之前被换成
 * 命名管道时，不带它的打开会一直等写入方：卡住后端的一个文件线程，进程也退不掉（B-9 整体审查第 1 条）。
 */
const NO_WAIT = constants.O_NONBLOCK ?? 0;

/** 一本加载上的 skill：文件夹名、名字和说明（都已经合成一行、截好）。 */
export type Skill = { readonly folder: string; readonly name: string; readonly description: string };

/** 一个没加载上的文件夹和原因。原因只是固定的几种加行号，不带文件内容。 */
export type SkillProblem = { readonly folder: string; readonly reason: string };

/** 目录：加载上的和没加载上的，都按文件夹名排好。 */
export type SkillCatalog = { readonly skills: readonly Skill[]; readonly problems: readonly SkillProblem[] };

/** 读一个文件夹的结果：加载上了（可能带几条只记日志的警告），或者没加载上和原因。 */
export type FolderResult =
	| { readonly kind: "skill"; readonly skill: Skill; readonly warnings: readonly string[] }
	| { readonly kind: "problem"; readonly reason: string };

/** skill 文件夹在本机（服务器）上的路径：数据目录的 workspace/skills。容器里就是 /workspace/skills。 */
export function skillsDir(dataDir: string): string {
	return join(dataDir, "workspace", "skills");
}

/** 按码点比较两个字符串，目录和没加载上的都按文件夹名这样排。 */
export function byCodePoint(a: string, b: string): number {
	const x = [...a];
	const y = [...b];
	for (let i = 0; i < Math.min(x.length, y.length); i++) {
		const diff = (x[i]?.codePointAt(0) ?? 0) - (y[i]?.codePointAt(0) ?? 0);
		if (diff !== 0) return diff;
	}
	return x.length - y.length;
}

/** 开头那段里的一个字段：控制字符换成空格，再合成一行，按码点数截到 limit 个；ellipsis 时截了的加"…"。 */
function fieldText(text: string, limit: number, ellipsis: boolean): string {
	const flat = collapseSpaces(text.replace(/\p{Cc}/gu, " "));
	return ellipsis ? clip(flat, limit) : [...flat].slice(0, limit).join("");
}

/** bytes 里 [from, to) 这一行去掉行尾的 \r、空格和制表符以后，是不是正好三个减号。 */
function isFence(bytes: Uint8Array, from: number, to: number): boolean {
	let end = to;
	while (end > from && (bytes[end - 1] === 0x0d || bytes[end - 1] === 0x20 || bytes[end - 1] === 0x09)) end--;
	return end - from === 3 && bytes[from] === 0x2d && bytes[from + 1] === 0x2d && bytes[from + 2] === 0x2d;
}

/**
 * 在 SKILL.md 开头的字节里找用 --- 包起来的那一段，返回中间的字节（不含两行 ---）；找不到时为 undefined。
 * 开头可以有 BOM；第一行必须是 ---，往下第一个只有 --- 的行是结束。按字节找：换行和减号在 UTF-8 里不会出现在
 * 多字节字符的中间，所以正文里有不合法的 UTF-8 也不影响。complete 为 false（只读了文件的前一部分）时，
 * 最后一行可能没读全，不算。
 */
export function frontmatterBytes(head: Uint8Array, complete: boolean): Uint8Array | undefined {
	const start = head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf ? 3 : 0;
	let lineStart = start;
	let inside: number | undefined;
	while (lineStart <= head.length) {
		const newline = head.indexOf(0x0a, lineStart);
		if (newline === -1 && !complete) return undefined;
		const lineEnd = newline === -1 ? head.length : newline;
		if (isFence(head, lineStart, lineEnd)) {
			if (inside !== undefined) return head.subarray(inside, lineStart);
			inside = newline === -1 ? head.length : newline + 1;
		} else if (inside === undefined) {
			// 第一行就不是 ---：没有开头那段。
			return undefined;
		}
		if (newline === -1) return undefined;
		lineStart = newline + 1;
	}
	return undefined;
}

/** 名字的警告（只记日志，照样加载）：没写、不是一段文字、不合规范、和文件夹名不一样。 */
function nameWarnings(declared: unknown, name: string, folder: string): string[] {
	if (declared === undefined || declared === null) return ["没写 name，用文件夹名"];
	if (typeof declared !== "string" || declared.trim() === "") return ["name 不是一段文字，用文件夹名"];
	const warnings: string[] = [];
	if (!NAME_PATTERN.test(declared) || charCount(declared) > MAX_NAME) {
		warnings.push("name 不合规范（规范：小写字母、数字和连字符，最多 64 个字符）");
	}
	if (name !== folder) warnings.push("name 和文件夹名不一样");
	return warnings;
}

/**
 * 从 SKILL.md 开头的字节解析出一本 skill（规格 3.18）。宽松地读，照 pi 和规范的接入指南：
 * - 开头那段要能找到、是 UTF-8、是合法的 YAML，description 是不为空的字符串，否则没加载上；
 * - name 是字符串时用它，否则用文件夹名；不合规范、和文件夹名不一样只记警告，照样加载；
 * - 两项都合成一行、截到规范的上限；其他字段不看。
 * complete 为 false 表示只读了文件的前 HEAD_BYTES 个字节。
 */
export function parseSkill(folder: string, head: Uint8Array, complete: boolean): FolderResult {
	const bytes = frontmatterBytes(head, complete);
	if (bytes === undefined) return { kind: "problem", reason: "SKILL.md 开头没有用 --- 包起来的一段" };
	let text: string;
	try {
		text = toLf(utf8.decode(bytes));
	} catch {
		return { kind: "problem", reason: "开头那段不是 UTF-8 编码" };
	}
	let value: unknown;
	try {
		// logLevel "error"：出错时抛出，警告不打印到后端的终端。
		value = parse(text, { logLevel: "error" });
	} catch (error) {
		// 行号换算成 SKILL.md 里的行号：开头那段从文件的第 2 行起（第 1 行是 ---）。
		const line = error instanceof YAMLParseError ? error.linePos?.[0]?.line : undefined;
		return { kind: "problem", reason: `开头那段不是合法的 YAML${line === undefined ? "" : `（第 ${line + 1} 行）`}` };
	}
	const fields = typeof value === "object" && value !== null && !Array.isArray(value) ? value : {};
	const { name: declared, description: rawDescription } = fields as { name?: unknown; description?: unknown };
	const description = typeof rawDescription === "string" ? fieldText(rawDescription, MAX_DESCRIPTION, true) : "";
	if (description === "") return { kind: "problem", reason: "开头那段没有 description" };
	const cleaned = typeof declared === "string" ? fieldText(declared, MAX_NAME, false) : "";
	const name = cleaned === "" ? folder : cleaned;
	return { kind: "skill", skill: { folder, name, description }, warnings: nameWarnings(declared, name, folder) };
}

/** 一个文件的"样子"：修改时间、改属性的时间、大小和 inode 一样，就当作没变，不重读。 */
function stampOf(stats: Stats): string {
	return `${stats.mtimeMs}:${stats.ctimeMs}:${stats.size}:${stats.ino}`;
}

/** 一个文件夹该记的日志：没加载上写原因，有警告写警告；都没有时为 undefined。 */
function logLine(folder: string, result: FolderResult): string | undefined {
	if (result.kind === "problem") return `skill 文件夹 ${folder} 没能加载：${result.reason}`;
	if (result.warnings.length === 0) return undefined;
	return `skill 文件夹 ${folder}：${result.warnings.join("；")}，照样加载`;
}

/**
 * 所有对话共用的 skill 目录（整个后端一个）。每次准备请求时调 catalog() 看一遍文件夹：只 readdir，再给每个文件夹的
 * SKILL.md 做一次 lstat，变了才重读。日志在某个文件夹的情况第一次出现或者变了时记一行，同样的不重复记。
 */
export class Skills {
	readonly #root: string;
	readonly #log: (line: string) => void;
	/** 文件夹名 → 上次读 SKILL.md 时它的样子和结果。 */
	readonly #cache = new Map<string, { readonly stamp: string; readonly result: FolderResult }>();
	/** 文件夹名 → 上次为它记的那行日志。 */
	readonly #logged = new Map<string, string>();

	/** dataDir 是后端的数据目录，skill 在它的 workspace/skills 里；log 写后端日志。 */
	constructor(dataDir: string, log: (line: string) => void) {
		this.#root = skillsDir(dataDir);
		this.#log = log;
	}

	/**
	 * 看一遍 skills 文件夹，返回目录。只看下一层的文件夹：名字以 . 开头的跳过，直接放的文件不管，
	 * 是链接的（不管指向哪）不加载。文件夹不存在时目录是空的；读不了它本身、它本身是链接时抛错（片段沿用已经显示的内容）。
	 */
	async catalog(): Promise<SkillCatalog> {
		let entries: Dirent[];
		try {
			// skills 本身也不跟随链接：容器里能把它换成指向服务器上任意位置的链接，后端跟着去列，会把那里的文件夹名写进目录。
			if ((await lstat(this.#root)).isSymbolicLink()) throw new Error("skill 文件夹是链接，不支持");
			entries = await readdir(this.#root, { withFileTypes: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			entries = [];
		}
		const skills: Skill[] = [];
		const problems: SkillProblem[] = [];
		const seen = new Set<string>();
		for (const entry of entries.sort((a, b) => byCodePoint(a.name, b.name))) {
			if (entry.name.startsWith(".")) continue;
			let result: FolderResult;
			if (entry.isSymbolicLink()) result = { kind: "problem", reason: "是链接，不支持" };
			else if (entry.isDirectory()) result = await this.#folder(entry.name);
			else continue;
			seen.add(entry.name);
			if (result.kind === "skill") skills.push(result.skill);
			else problems.push({ folder: entry.name, reason: result.reason });
			this.#report(entry.name, result);
		}
		for (const folder of [...this.#cache.keys()]) if (!seen.has(folder)) this.#cache.delete(folder);
		for (const folder of [...this.#logged.keys()]) if (!seen.has(folder)) this.#logged.delete(folder);
		return { skills, problems };
	}

	/**
	 * 读一个文件夹：先 lstat 它的 SKILL.md，和缓存里的样子一样就用缓存，否则读开头那段、解析、记进缓存。
	 * 看不了属性、打不开、读不了的不记进缓存，下次再试。
	 */
	async #folder(folder: string): Promise<FolderResult> {
		const path = join(this.#root, folder, "SKILL.md");
		let stats: Stats;
		try {
			stats = await lstat(path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT")
				return { kind: "problem", reason: "里面没有 SKILL.md" };
			return { kind: "problem", reason: `读不了 SKILL.md（${errorCode(error)}）` };
		}
		if (stats.isSymbolicLink()) return { kind: "problem", reason: "SKILL.md 是链接，不支持" };
		if (!stats.isFile()) return { kind: "problem", reason: "SKILL.md 不是普通文件" };
		const stamp = stampOf(stats);
		const cached = this.#cache.get(folder);
		if (cached?.stamp === stamp) return cached.result;
		let result: FolderResult;
		try {
			result = await readSkill(folder, path, stats.size);
		} catch (error) {
			// 打不开、读到一半出错多半是一时的：不记进缓存，文件的样子没变下次也再试（全仓审阅第 10 项）。
			return { kind: "problem", reason: `读不了 SKILL.md（${errorCode(error)}）` };
		}
		this.#cache.set(folder, { stamp, result });
		return result;
	}

	/** 某个文件夹该记的日志和上次记的不一样时记一行；没什么可记时忘掉上次的，以后再出问题还会记。 */
	#report(folder: string, result: FolderResult): void {
		const line = logLine(folder, result);
		if (line === undefined) {
			this.#logged.delete(folder);
			return;
		}
		if (this.#logged.get(folder) === line) return;
		this.#logged.set(folder, line);
		this.#log(line);
	}
}

/**
 * 读 SKILL.md 的前 HEAD_BYTES 个字节（不跟随链接，不等命名管道）再解析。打开以后再查一次是不是普通文件：看过以后、
 * 打开之前被换成文件夹、命名管道时，在这里挡下。打不开、读不了时抛错，由调用方写成没加载上的原因。
 */
async function readSkill(folder: string, path: string, size: number): Promise<FolderResult> {
	const handle = await open(path, constants.O_RDONLY | NO_FOLLOW | NO_WAIT);
	try {
		if (!(await handle.stat()).isFile()) return { kind: "problem", reason: "SKILL.md 不是普通文件" };
		const buffer = new Uint8Array(Math.min(size, HEAD_BYTES));
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		return parseSkill(folder, buffer.subarray(0, bytesRead), size <= HEAD_BYTES);
	} finally {
		await handle.close();
	}
}

/**
 * 片段 skills 开头的说明（规格 3.18）。root 是模型看到的 skill 文件夹的路径。两个内置 skill 的名字直接写在这里
 * （builtin.ts 的 BUILTIN_SKILLS，测试核对两处一致）：从那里引会和 builtin.ts 互相引用。
 */
function lead(root: string): string {
	return [
		`skill 是针对某类任务的操作手册。${root}/ 下每个文件夹是一个 skill，里面的 SKILL.md 开头写着名字和说明，下面是做法，有的还带脚本、参考资料和模板。任务和下面某个 skill 的说明对得上时，先用 read 读它的 SKILL.md，再照着做：手册里的相对路径从 SKILL.md 所在的文件夹算起，调用工具时写成绝对路径；脚本用 bash 运行，产出写到工作文件夹，不要写进 skill 的文件夹。`,
		"只在用户要求时装、写、改、删 skill：装网上的，先读 tga-skill-installer；写新的、改或删已有的，先读 tga-skill-creator。用户没提时，不要自己建 skill，也不要提议建。装、写、改、删了 skill，都在回复里告诉用户。tga-skill-installer 和 tga-skill-creator 是内置的，每次启动都会换回原样，不要改它们。",
	].join("\n");
}

/**
 * 片段 skills 的全文（规格 3.18）：开头的说明；"现在有这些 skill："，每本两行（名字和 SKILL.md 的路径，下一行缩进写说明），
 * 一本都没有时写"现在还没有 skill。"；有没加载上的时，最后一段列出文件夹和原因。root 是模型看到的 skill 文件夹的路径
 * （容器模式是 /workspace/skills，本机模式是本机的路径），路径用 / 拼接。
 */
export function skillsSection(catalog: SkillCatalog, root: string): string {
	const parts = [lead(root)];
	if (catalog.skills.length === 0) parts.push("现在还没有 skill。");
	else {
		const lines = catalog.skills.map(
			(skill) => `- ${skill.name}（${root}/${skill.folder}/SKILL.md）\n  ${skill.description}`,
		);
		parts.push(["现在有这些 skill：", ...lines].join("\n"));
	}
	if (catalog.problems.length > 0) {
		const lines = catalog.problems.map((problem) => `- ${problem.folder}：${problem.reason}`);
		parts.push(["这些文件夹没能加载成 skill：", ...lines].join("\n"));
	}
	return parts.join("\n\n");
}
