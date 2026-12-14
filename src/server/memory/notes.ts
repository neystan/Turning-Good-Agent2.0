// 笔记文件（阶段文档 B-5 的 6.1）：数据目录 memory/ 里的 Markdown 文件，全局的在 global.md，对话独享的在
// conversations/<对话编号>.md。开发者能直接打开看、直接改。
// 这里管文件的解析和写回、编号、来源行、括号里的说明，以及按文件的大小和修改时间发现手工改动（NoteFiles）。
// 不碰全文索引，也不排队：这两样由 memory.ts 管。
import { createHash } from "node:crypto";
import { mkdir, readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeAtomically } from "../../shared/atomic-write.ts";
import { errorCode, normalizeText, readRawText, restoreFormat } from "../text-file.ts";

/** 笔记的范围：全局，或者某个对话独享（对话编号）。 */
export type NoteScope = "global" | number;

/** 一条笔记最多这么多个字（按 Unicode 码点数）。 */
export const NOTE_LIMIT = 500;

/** 来源的一项"记"或"改"：在哪个对话、对着哪条用户消息（条目编号，找不到用户消息时没有）、什么时候（系统时区，到分钟）。 */
export type WrittenItem = {
	readonly kind: "记" | "改" | "据";
	readonly conversationId: number;
	readonly entryId?: number;
	readonly time: string;
};

/** 来源的一项：记或改；开发者手写的笔记第一项是"手写"。 */
export type SourceItem = WrittenItem | { readonly kind: "手写"; readonly id?: string };

/** 一条笔记。sources 的第一项是"记"或"手写"，之后记录修改和额外依据。 */
export type Note = {
	readonly id: string;
	readonly scope: NoteScope;
	readonly content: string;
	readonly sources: readonly SourceItem[];
};

/** 文件里的一段：认不出的一行，原样保留；或者一条笔记，raw 是它在文件里原来的行（没改过的照抄回去）。 */
type Part =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "note"; readonly note: Note; readonly raw?: readonly string[] };

/** 解析好的一个笔记文件：按行的顺序。 */
export type NoteFile = { readonly scope: NoteScope; readonly parts: readonly Part[] };

/** 来源行：缩进、写在〔〕里。 */
const SOURCE_LINE = /^\s*〔(.*)〕\s*$/u;
/** 来源行开头的编号：n 加任务编号、d 加整理序号，或者 h 加 8 位十六进制。 */
const NOTE_ID = /^(?:[nd]\d+|h[0-9a-f]{8})$/;
/** 来源的一项"记"或"改"：对话、条目（可以没有）、时间，用" · "隔开。 */
const SOURCE_ITEM = /^(记|改|据)：对话 (\d+)(?: · 条目 (\d+))? · (\d{4}-\d{2}-\d{2} \d{2}:\d{2})$/u;

/** 范围在索引和日志里的写法：global，或者对话编号的十进制。 */
export function scopeKey(scope: NoteScope): string {
	return scope === "global" ? "global" : String(scope);
}

/** scopeKey() 的反过来。认不出时为 undefined。 */
export function scopeFromKey(key: string): NoteScope | undefined {
	if (key === "global") return "global";
	return /^[1-9]\d*$/.test(key) ? Number(key) : undefined;
}

/** 范围的先后：global 在前，对话按编号从小到大。解析的先后决定重复的编号归谁。 */
export function byScope(a: NoteScope, b: NoteScope): number {
	if (a === "global") return b === "global" ? 0 : -1;
	return b === "global" ? 1 : a - b;
}

/** 笔记文件相对 memory/ 的路径：global.md 或 conversations/<对话编号>.md。 */
export function noteFileName(scope: NoteScope): string {
	return scope === "global" ? "global.md" : join("conversations", `${scope}.md`);
}

/** 新建笔记文件时写在第一行的标题。 */
function fileTitle(scope: NoteScope): string {
	return scope === "global" ? "# 全局笔记" : `# 对话 ${scope} 的笔记`;
}

/** 笔记的内容：去掉首尾空白，换行和连续的空白合成一个空格（一条一行）。 */
export function normalizeContent(text: string): string {
	return text.replace(/\s+/gu, " ").trim();
}

/** 字符数，按 Unicode 码点数：一个汉字、一个字母都算一个。 */
export function charCount(text: string): number {
	return [...text].length;
}

/** 检查并整理笔记的内容：换行和连续的空白合成一个空格，去掉首尾空白；不能是空的，最多 NOTE_LIMIT 个字。 */
export function checkedContent(content: string): string {
	const normalized = normalizeContent(content);
	if (normalized === "") throw new Error("笔记的内容是空的");
	const count = charCount(normalized);
	if (count > NOTE_LIMIT) {
		throw new Error(`一条笔记最多 ${NOTE_LIMIT} 个字，这条有 ${count} 个；拆成几条，一条记一件事`);
	}
	return normalized;
}

/** 一行是笔记（"- 内容"）时返回去掉首尾空白的内容；不是、或者内容是空的时为 undefined。 */
function noteContent(line: string): string | undefined {
	if (!line.startsWith("- ")) return undefined;
	const content = line.slice(2).trim();
	return content === "" ? undefined : content;
}

/** 解析来源行：编号和各项来源。格式不对（改坏了）时为 undefined。 */
function parseSourceLine(line: string): { id: string; sources: SourceItem[] } | undefined {
	const inner = SOURCE_LINE.exec(line)?.[1];
	if (inner === undefined) return undefined;
	const [id = "", ...items] = inner.split("｜");
	if (!NOTE_ID.test(id) || items.length === 0) return undefined;
	const sources: SourceItem[] = [];
	for (const [index, item] of items.entries()) {
		if (item === "手写") {
			if (index !== 0 || !id.startsWith("h")) return undefined;
			sources.push({ kind: "手写" });
			continue;
		}
		// 整理时可以合并多条手写笔记。记下原编号，和本条自身的“手写”区分。
		if (/^手写：h[0-9a-f]{8}$/.test(item)) {
			sources.push({ kind: "手写", id: item.slice(3) });
			continue;
		}
		const match = SOURCE_ITEM.exec(item);
		if (match === null) return undefined;
		const kind = match[1] as "记" | "改" | "据";
		// 第一项是"记"（n 或 d 开头的编号）或"手写"（h 开头的），之后可以是"改"或额外依据"据"。
		if (index === 0 ? kind !== "记" || id.startsWith("h") : kind === "记") return undefined;
		const [, , conversationId = "", entryId, time = ""] = match;
		sources.push({
			kind,
			conversationId: Number(conversationId),
			...(entryId === undefined ? {} : { entryId: Number(entryId) }),
			time,
		});
	}
	return { id, sources };
}

/** 来源的一项写成文字。 */
function sourceItemText(item: SourceItem): string {
	if (item.kind === "手写") return item.id ? `手写：${item.id}` : "手写";
	const entry = item.entryId === undefined ? "" : ` · 条目 ${item.entryId}`;
	return `${item.kind}：对话 ${item.conversationId}${entry} · ${item.time}`;
}

/** 来源行：缩进两格，〔编号｜各项〕。 */
export function sourceLine(note: Note): string {
	return `  〔${[note.id, ...note.sources.map(sourceItemText)].join("｜")}〕`;
}

/**
 * 手写的笔记的编号：h 加上内容的 SHA-256 的前 8 位十六进制。和已有的编号重了（内容相同的两条手写笔记，
 * 或者极少见的散列碰撞）时，在内容后面加上序号再算，直到不重。
 */
function handwrittenId(content: string, taken: ReadonlySet<string>): string {
	for (let n = 1; ; n++) {
		const id = `h${createHash("sha256")
			.update(n === 1 ? content : `${content}\n${n}`)
			.digest("hex")
			.slice(0, 8)}`;
		if (!taken.has(id)) return id;
	}
}

/**
 * 解析一个笔记文件（已去掉 BOM、换行统一成 \n）：
 * - 以"- "开头、内容不空的一行是一条笔记，它下一行是格式正确的来源行时就是它的来源；
 * - 没有来源行的笔记（开发者手写的），编号按内容算（handwrittenId()），来源记作"手写"；
 * - 来源行改坏了、或者编号已经被别的笔记占了（复制了一条），那条当作手写的，那一行当作认不出的行；
 * - 认不出的行（标题、空行、说明）原样保留在原来的位置。
 * taken 是别的文件已经占用的编号，解析时把这个文件的编号也加进去，保证所有文件的编号都不重。
 */
export function parseNoteFile(text: string, scope: NoteScope, taken: Set<string>): NoteFile {
	const lines = text.split("\n");
	// 文件末尾的换行会多分出一个空串，写回时再补上。
	if (lines.at(-1) === "") lines.pop();
	const parts: Part[] = [];
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] ?? "";
		const content = noteContent(line);
		if (content === undefined) {
			parts.push({ kind: "text", text: line });
			continue;
		}
		const next = lines[index + 1];
		const source = next === undefined ? undefined : parseSourceLine(next);
		if (source !== undefined && next !== undefined && !taken.has(source.id)) {
			taken.add(source.id);
			parts.push({
				kind: "note",
				note: { id: source.id, scope, content, sources: source.sources },
				raw: [line, next],
			});
			index++;
			continue;
		}
		const id = handwrittenId(content, taken);
		taken.add(id);
		parts.push({ kind: "note", note: { id, scope, content, sources: [{ kind: "手写" }] }, raw: [line] });
	}
	return { scope, parts };
}

/** 一条笔记写回文件的行：没改过的照抄原来的行；改过或新记的是"- 内容"和来源行。 */
function partLines(part: Part): readonly string[] {
	if (part.kind === "text") return [part.text];
	return part.raw ?? [`- ${part.note.content}`, sourceLine(part.note)];
}

/** 把解析好的文件写回文字（用 \n 换行，末尾有换行）。 */
export function formatNoteFile(file: NoteFile): string {
	return file.parts
		.flatMap(partLines)
		.map((line) => `${line}\n`)
		.join("");
}

/** 文件里的所有笔记，按文件里的顺序。 */
export function notesOf(file: NoteFile | undefined): Note[] {
	return file?.parts.flatMap((part) => (part.kind === "note" ? [part.note] : [])) ?? [];
}

/** 在文件末尾加一条笔记。文件还不存在（undefined）时新建：第一行是标题，空一行。 */
export function withNote(file: NoteFile | undefined, note: Note): NoteFile {
	const parts: Part[] =
		file === undefined || file.parts.length === 0
			? [
					{ kind: "text", text: fileTitle(note.scope) },
					{ kind: "text", text: "" },
				]
			: [...file.parts];
	parts.push({ kind: "note", note });
	return { scope: note.scope, parts };
}

/** 把编号相同的那条换成 note（原地，按新的内容和来源写回）。 */
export function replacingNote(file: NoteFile, note: Note): NoteFile {
	return {
		scope: file.scope,
		parts: file.parts.map((part) =>
			part.kind === "note" && part.note.id === note.id ? { kind: "note", note } : part,
		),
	};
}

/** 去掉编号为 id 的那条笔记（它的内容行和来源行）。 */
export function withoutNote(file: NoteFile, id: string): NoteFile {
	return { scope: file.scope, parts: file.parts.filter((part) => part.kind !== "note" || part.note.id !== id) };
}

/** 范围的说法：全局；current 是当前的对话时说"本对话"，别的对话说"对话 12"。 */
export function scopeLabel(scope: NoteScope, current?: number): string {
	if (scope === "global") return "全局";
	return scope === current ? "本对话" : `对话 ${scope}`;
}

/** 来源一项"记"的说法："对话 12 条目 5123"，找不到用户消息时只有"对话 12"。 */
function origin(item: WrittenItem): string {
	return item.entryId === undefined
		? `对话 ${item.conversationId}`
		: `对话 ${item.conversationId} 条目 ${item.entryId}`;
}

/**
 * 括号里的说明（阶段文档 B-5 的 6.4）：
 * - 没改过：（n5130，全局，记于 2026-12-10，对话 12 条目 5123）；
 * - 改过：（n5130，全局，最后改于 2027-03-01；记于对话 12 条目 5123，在对话 60 改过），改过几次就列几个对话，同一个对话只列一次；
 * - 手写的：（h1a2b3c4d，全局，手写），改过的是（h1a2b3c4d，全局，最后改于 2027-03-01；手写，在对话 60 改过）。
 * current 是当前的对话，范围的说法见 scopeLabel()。
 */
export function noteMeta(note: Note, current?: number): string {
	const head = `${note.id}，${scopeLabel(note.scope, current)}`;
	const [first] = note.sources;
	const edits = note.sources.filter((item): item is WrittenItem => item.kind === "改");
	const last = edits.at(-1);
	if (last === undefined) {
		if (first === undefined || first.kind !== "记") return `（${head}，手写）`;
		return `（${head}，记于 ${first.time.slice(0, 10)}，${origin(first)}）`;
	}
	const where = [...new Set(edits.map((item) => item.conversationId))].join("、");
	const from = first === undefined || first.kind !== "记" ? "手写" : `记于${origin(first)}`;
	return `（${head}，最后改于 ${last.time.slice(0, 10)}；${from}，在对话 ${where} 改过）`;
}

/** 一条笔记给模型看的一行："- 内容（说明）"。 */
export function noteLine(note: Note, current?: number): string {
	return `- ${note.content}${noteMeta(note, current)}`;
}

/** 各时区"年-月-日 时:分"的格式化器，每个时区只建一次。 */
const minuteFormatters = new Map<string, Intl.DateTimeFormat>();

/** 来源里的时间：按给定的时区写成 YYYY-MM-DD HH:mm，不带时差。 */
export function minuteText(timestamp: number, timeZone: string): string {
	let format = minuteFormatters.get(timeZone);
	if (format === undefined) {
		format = new Intl.DateTimeFormat("en-US", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
		});
		minuteFormatters.set(timeZone, format);
	}
	const parts = Object.fromEntries(format.formatToParts(timestamp).map((part) => [part.type, part.value]));
	return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

/** 内存里的一个笔记文件：上次读时的大小和修改时间，解析好的内容（文件不存在时没有），原文（写回时恢复 BOM 和换行），读不了时的原因。 */
type Cached = {
	readonly stamp: string | undefined;
	readonly file?: NoteFile;
	readonly raw?: string;
	readonly error?: string;
};

/** 内存里一个范围现在的样子：文件的大小和修改时间（文件不存在时为 undefined）和它的笔记。 */
export type ScopeState = { readonly stamp: string | undefined; readonly notes: Note[] };

/**
 * memory/ 里的笔记文件，记在内存里。每次用之前调用 refresh()：比一下文件的大小和修改时间，变了的重新读、解析。
 * 不排队：调用方（memory.ts）保证同一时间只有一个操作在用它。
 */
export class NoteFiles {
	readonly #dir: string;
	readonly #log: (line: string) => void;
	readonly #cache = new Map<string, Cached>();

	/** dir 是数据目录里的 memory/。 */
	constructor(dir: string, log: (line: string) => void) {
		this.#dir = dir;
		this.#log = log;
	}

	/** 一个范围的笔记文件的完整路径。 */
	path(scope: NoteScope): string {
		return join(this.#dir, noteFileName(scope));
	}

	/**
	 * 磁盘上现在有笔记文件的范围，加上内存里记着的（文件可能刚被删掉）：global 和 conversations/ 里 <对话编号>.md 的文件。
	 * 按 byScope() 排。
	 */
	async scopes(): Promise<NoteScope[]> {
		const keys = new Set<string>(["global", ...this.#cache.keys()]);
		try {
			for (const name of await readdir(join(this.#dir, "conversations"))) {
				const match = /^([1-9]\d*)\.md$/.exec(name);
				if (match?.[1] !== undefined) keys.add(match[1]);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		return [...keys]
			.flatMap((key) => {
				const scope = scopeFromKey(key);
				return scope === undefined ? [] : [scope];
			})
			.sort(byScope);
	}

	/**
	 * 让内存里的笔记文件和磁盘一致，返回这次重新读过的范围。先比 scopes 里各文件的大小和修改时间；有变了的
	 * （包括新出现的、被删掉的），再把其他笔记文件也比一遍，变了的放进同一轮：开发者手工把一条笔记从一个文件
	 * 挪到另一个文件时，两个文件要一起重新读，不然挪过去的那条会和旧内容里的自己撞上编号，被当成复制的。
	 * 这一轮的文件按 byScope() 的顺序解析，它们旧内容里的编号不算占用；真复制的，排在前面的文件保留编号。
	 * 读不了的（不是合法的 UTF-8、没有权限等）记一行日志，记下原因，state() 给不出它的样子。
	 */
	async refresh(scopes: readonly NoteScope[]): Promise<NoteScope[]> {
		const changed = await this.#changed(scopes);
		if (changed.length === 0) return [];
		const asked = new Set(scopes.map(scopeKey));
		changed.push(...(await this.#changed((await this.scopes()).filter((scope) => !asked.has(scopeKey(scope))))));
		changed.sort((a, b) => byScope(a.scope, b.scope));
		// 上次读不了的原因先留着：这次还是同一个文件、同一个原因就不再记日志。
		const failed = new Map<string, Cached>();
		for (const { scope } of changed) {
			const key = scopeKey(scope);
			const cached = this.#cache.get(key);
			if (cached?.error !== undefined) failed.set(key, cached);
			this.#cache.delete(key);
		}
		for (const { scope, stamp } of changed) {
			const key = scopeKey(scope);
			this.#cache.set(key, await this.#read(scope, stamp, failed.get(key)));
		}
		return changed.map(({ scope }) => scope);
	}

	/** 跨文件移动后一起重读两边，避免恢复过程中把同编号的目标当作手写副本。 */
	invalidate(scopes: readonly NoteScope[]): void {
		for (const scope of scopes) this.#cache.delete(scopeKey(scope));
	}

	/**
	 * scopes 里大小和修改时间和内存里记的不一样的（包括还没读过的），连同刚看到的大小和修改时间。上次读不了的也算：
	 * 读错误可能是一时的，文件没变也要再读一次，不然这个文件会一直用不了，直到重启后端或者动一下文件（全仓审阅第 10 项）。
	 */
	async #changed(scopes: readonly NoteScope[]): Promise<{ scope: NoteScope; stamp: string | undefined }[]> {
		const changed: { scope: NoteScope; stamp: string | undefined }[] = [];
		for (const scope of scopes) {
			const stamp = await fileStamp(this.path(scope));
			const cached = this.#cache.get(scopeKey(scope));
			if (cached === undefined || cached.stamp !== stamp || cached.error !== undefined)
				changed.push({ scope, stamp });
		}
		return changed;
	}

	/**
	 * 读一个范围的文件、解析成内存里的样子；stamp 是刚看到的大小和修改时间。读不了时记下原因、记一行日志；
	 * failed 是上次读不了时记的，文件没变、原因也一样就不再记日志（一直读不了的文件每次用到都会重读）。
	 */
	async #read(scope: NoteScope, stamp: string | undefined, failed?: Cached): Promise<Cached> {
		if (stamp === undefined) return { stamp };
		const path = this.path(scope);
		let raw: string | undefined;
		try {
			raw = await readRawText(path);
		} catch (error) {
			const code = errorCode(error);
			if (failed?.stamp !== stamp || failed.error !== code) {
				this.#log(`读不了笔记文件 ${path}（${code}），先不用它的笔记`);
			}
			return { stamp, error: code };
		}
		// 刚看完文件就被删掉了：按不存在处理，下次再看。
		if (raw === undefined) return { stamp: undefined };
		const file = parseNoteFile(normalizeText(raw), scope, this.#takenExcept(scopeKey(scope)));
		return { stamp, file, raw };
	}

	/**
	 * 内存里一个范围现在的样子（先 refresh()）。读不了的文件、没有 refresh 过的范围为 undefined：
	 * 调用方不能据此改索引，免得一时读不了就当作笔记全删了。
	 */
	state(scope: NoteScope): ScopeState | undefined {
		const cached = this.#cache.get(scopeKey(scope));
		if (cached === undefined || cached.error !== undefined) return undefined;
		return { stamp: cached.stamp, notes: notesOf(cached.file) };
	}

	/** 内存里一个范围的文件；不存在时为 undefined。读不了时抛错，写明原因（不能在读不了的文件上改写，原文会丢）。 */
	file(scope: NoteScope): NoteFile | undefined {
		const cached = this.#cache.get(scopeKey(scope));
		if (cached?.error !== undefined) {
			throw new Error(
				`读不了笔记文件 memory/${noteFileName(scope).replaceAll("\\", "/")}（${cached.error}），先修好它`,
			);
		}
		return cached?.file;
	}

	/** 内存里一个范围的笔记；读不了的文件当作没有。 */
	notes(scope: NoteScope): Note[] {
		return notesOf(this.#cache.get(scopeKey(scope))?.file);
	}

	/** 内存里有没有读不了的笔记文件：有的话，按编号找不到的笔记不一定是删了，可能就在那个文件里。 */
	anyUnreadable(): boolean {
		for (const cached of this.#cache.values()) if (cached.error !== undefined) return true;
		return false;
	}

	/** 按编号在内存里所有的文件中找一条笔记。 */
	find(id: string): Note | undefined {
		for (const cached of this.#cache.values()) {
			const note = notesOf(cached.file).find((item) => item.id === id);
			if (note !== undefined) return note;
		}
		return undefined;
	}

	/**
	 * 把一个范围的文件写成 file：整份重写，先写临时文件再改名替换（新建的文件只有自己能读写，0600），恢复原来的 BOM
	 * 和换行；第一次写时建目录。写好后更新内存，返回文件新的大小和修改时间。出错时文件和内存都不变。
	 */
	async write(file: NoteFile): Promise<string> {
		const key = scopeKey(file.scope);
		const path = this.path(file.scope);
		const text = restoreFormat(formatNoteFile(file), this.#cache.get(key)?.raw);
		await mkdir(dirname(path), { recursive: true, mode: 0o700 });
		await writeAtomically(path, text);
		const stamp = (await fileStamp(path)) ?? "";
		this.#cache.set(key, { stamp, file, raw: text });
		return stamp;
	}

	/** 除了 key 这个范围，内存里所有文件已经占用的编号。 */
	#takenExcept(key: string): Set<string> {
		const taken = new Set<string>();
		for (const [other, cached] of this.#cache) {
			if (other === key) continue;
			for (const note of notesOf(cached.file)) taken.add(note.id);
		}
		return taken;
	}
}

/** 文件的大小和修改时间（纳秒），写成"大小:修改时间"；文件不存在时为 undefined。 */
async function fileStamp(path: string): Promise<string | undefined> {
	try {
		const info = await stat(path, { bigint: true });
		return `${info.size}:${info.mtimeNs}`;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}
