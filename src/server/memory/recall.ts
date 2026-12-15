// 自动附上（阶段文档 B-5 的 6.4）：每条用户消息后面附上几条相关的笔记。
// 这里管附上记录 memory/attached/<对话编号>.jsonl 的读写，以及把笔记拼进发给模型的用户消息；找哪几条由 memory.ts 定。
// 附上记录是派生的数据：每条用户消息附了哪几条、当时的原文，以后每次请求照它原样附上，原始对话（tga.db）不变。
import { appendFile, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { UserMessage } from "@earendil-works/pi-ai";
import { writeAtomically } from "../../shared/atomic-write.ts";
import { withoutDispatchTail, withoutHeaderLine } from "../header-line.ts";
import { errorCode, readRawText } from "../text-file.ts";

/** 每条用户消息最多附上这么多条笔记。 */
export const ATTACH_LIMIT = 5;

/** 附上的笔记前面的一行，告诉模型这不是用户说的话。 */
export const ATTACH_HEADER = "（以下是根据这句话自动找到的笔记，不是用户说的话；可能过时，以用户这次说的为准）";

/** 附上的一条笔记：编号、内容和括号里的说明，都是附上那一刻的原文。 */
export type AttachedNote = { readonly id: string; readonly content: string; readonly meta: string };

/** 一条用户消息的附上记录：消息的时间（毫秒，用来和请求里的消息对上）、条目编号（找不到时没有）、附上的笔记（可以是空的）。 */
export type AttachRecord = {
	readonly time: number;
	readonly entryId?: number;
	readonly notes: readonly AttachedNote[];
};

/** 附上记录变了的一条：哪个对话的哪条用户消息，现在附着哪几条笔记（空的表示不再附任何笔记）。 */
export type AttachChange = { readonly conversationId: number; readonly record: AttachRecord };

/** 拼进消息的一段文字：开头一行说明，下面每条笔记一行"- 内容（说明）"。 */
export function attachedBlock(notes: readonly AttachedNote[]): string {
	return [ATTACH_HEADER, ...notes.map((note) => `- ${note.content}${note.meta}`)].join("\n");
}

/**
 * 把附上的笔记拼进一条用户消息，返回新的消息：文字消息在后面加一个空行和这段；内容是列表（带图片）的，
 * 在最后加一段文字。没有笔记时原样返回。
 */
export function withAttached(message: UserMessage, notes: readonly AttachedNote[]): UserMessage {
	if (notes.length === 0) return message;
	const block = attachedBlock(notes);
	if (typeof message.content === "string") return { ...message, content: `${message.content}\n\n${block}` };
	return { ...message, content: [...message.content, { type: "text", text: block }] };
}

/**
 * 用户消息里用来找相关笔记的文字：图片不算；定时任务、后台命令、子 agent 送来的消息去掉开头那行，子 agent 的再去掉下面的提示行
 * （withoutHeaderLine()，B-6 的 6.6、B-7 的 6.3）；Router 派活的消息去掉末尾的备注和提示，只用开发者的原话
 * （withoutDispatchTail()，C-1 的 6.9）。算向量和按关键词找都用去掉以后的文字。
 */
export function userText(message: UserMessage): string {
	const { content } = message;
	const text =
		typeof content === "string"
			? content
			: content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
	return withoutDispatchTail(withoutHeaderLine(text));
}

/** 一行记录是不是格式正确的 AttachRecord（文件被手工改坏、或者写到一半时会有认不出的行）。 */
function isRecord(value: unknown): value is AttachRecord {
	if (typeof value !== "object" || value === null) return false;
	const { time, entryId, notes } = value as Record<string, unknown>;
	if (typeof time !== "number" || (entryId !== undefined && typeof entryId !== "number")) return false;
	return (
		Array.isArray(notes) &&
		notes.every((note: unknown) => {
			const fields = note as Record<string, unknown> | null;
			return typeof fields?.id === "string" && typeof fields.content === "string" && typeof fields.meta === "string";
		})
	);
}

/**
 * 内存里一个对话的附上记录：按消息的时间放；文件末尾没有换行（上次写到一半）时，下次追加前先补一个。
 * checked 表示这个进程里已经按现有的笔记核对过、里面没有已经删掉的笔记；没核对过的不能直接发给模型。
 */
type Loaded = { readonly byTime: Map<number, AttachRecord>; unterminated: boolean; checked: boolean };

/**
 * memory/attached/ 里各对话的附上记录，第一次用到时读进内存。平时只往文件末尾加行；删笔记时整份重写
 * （先写临时文件再改名）。不排队：调用方（memory.ts）保证同一时间只有一个操作在用它。
 * 内存里的记录和文件一致。读进来以后还没核对的（checked() 为 false），由调用方按现有的笔记核对后再用：
 * 上次删笔记时可能没清成（后端中途退出、文件一时读写不了），索引重建以后也比不出手工删掉的。
 */
export class AttachedRecords {
	readonly #dir: string;
	readonly #log: (line: string) => void;
	readonly #loaded = new Map<number, Loaded>();

	/** dir 是数据目录里的 memory/attached/。 */
	constructor(dir: string, log: (line: string) => void) {
		this.#dir = dir;
		this.#log = log;
	}

	/** 一个对话的附上记录文件。 */
	#path(conversationId: number): string {
		return join(this.#dir, `${conversationId}.jsonl`);
	}

	/**
	 * 一个对话的附上记录，按消息的时间；第一次读后放在内存里。文件不存在时是空的。认不出的行跳过、记一行日志；
	 * 时间重复的以先写的为准。读不了文件时抛错。
	 */
	async load(conversationId: number): Promise<ReadonlyMap<number, AttachRecord>> {
		return (await this.#load(conversationId)).byTime;
	}

	/** load() 的内部版本，带着文件末尾有没有换行。 */
	async #load(conversationId: number): Promise<Loaded> {
		const cached = this.#loaded.get(conversationId);
		if (cached !== undefined) return cached;
		const path = this.#path(conversationId);
		const text = (await readRawText(path)) ?? "";
		const byTime = new Map<number, AttachRecord>();
		let broken = 0;
		for (const line of text.split("\n")) {
			if (line.trim() === "") continue;
			let value: unknown;
			try {
				value = JSON.parse(line);
			} catch {
				value = undefined;
			}
			if (!isRecord(value)) {
				broken++;
				continue;
			}
			if (!byTime.has(value.time)) byTime.set(value.time, value);
		}
		if (broken > 0) this.#log(`附上记录 ${path} 有 ${broken} 行认不出，跳过`);
		const loaded: Loaded = { byTime, unterminated: text !== "" && !text.endsWith("\n"), checked: false };
		this.#loaded.set(conversationId, loaded);
		return loaded;
	}

	/** 给一条用户消息加一条记录：往文件末尾加一行（第一次写时建目录，新文件只有自己能读写），再记进内存。 */
	async append(conversationId: number, record: AttachRecord): Promise<void> {
		const loaded = await this.#load(conversationId);
		await mkdir(this.#dir, { recursive: true, mode: 0o700 });
		const line = `${loaded.unterminated ? "\n" : ""}${JSON.stringify(record)}\n`;
		await appendFile(this.#path(conversationId), line, { mode: 0o600 });
		loaded.unterminated = false;
		if (!loaded.byTime.has(record.time)) loaded.byTime.set(record.time, record);
	}

	/** 这个对话的记录读进内存以后，有没有按现有的笔记核对过。 */
	checked(conversationId: number): boolean {
		return this.#loaded.get(conversationId)?.checked ?? false;
	}

	/** 记下这个对话的记录核对过了：里面的笔记现在都还在。还没读进内存的不记。 */
	markChecked(conversationId: number): void {
		const loaded = this.#loaded.get(conversationId);
		if (loaded !== undefined) loaded.checked = true;
	}

	/**
	 * 从记录里去掉这些编号的笔记，改了的文件整份重写。返回改了的记录。only 给了就只看这一个对话，否则看所有对话。
	 * 读不了、写不了的文件记一行日志、跳过，不让删笔记跟着失败：它的记录里还留着删掉的笔记，记成还没核对，
	 * 下次用到这个对话的记录时再清（Memory 的 #recordsOf()）。
	 */
	async purge(ids: ReadonlySet<string>, only?: number): Promise<AttachChange[]> {
		const changes: AttachChange[] = [];
		for (const conversationId of only === undefined ? await this.#conversations() : [only]) {
			let loaded: Loaded;
			try {
				loaded = await this.#load(conversationId);
			} catch (error) {
				this.#log(`读不了附上记录 ${this.#path(conversationId)}（${errorCode(error)}），没能清掉删掉的笔记`);
				continue;
			}
			const changed: AttachRecord[] = [];
			const next = new Map<number, AttachRecord>();
			for (const [time, record] of loaded.byTime) {
				const notes = record.notes.filter((note) => !ids.has(note.id));
				const kept = notes.length === record.notes.length ? record : { ...record, notes };
				if (kept !== record) changed.push(kept);
				next.set(time, kept);
			}
			if (changed.length === 0) continue;
			const text = [...next.values()].map((record) => `${JSON.stringify(record)}\n`).join("");
			try {
				await writeAtomically(this.#path(conversationId), text);
			} catch (error) {
				this.#log(`写不了附上记录 ${this.#path(conversationId)}（${errorCode(error)}），没能清掉删掉的笔记`);
				loaded.checked = false;
				continue;
			}
			// 写好以后原地换掉内存里的记录：手里拿着这个 Map 的调用方也看得到。
			for (const [time, record] of next) loaded.byTime.set(time, record);
			loaded.unterminated = false;
			for (const record of changed) changes.push({ conversationId, record });
		}
		return changes;
	}

	/** 有附上记录文件的对话，加上内存里记着的。 */
	async #conversations(): Promise<number[]> {
		const ids = new Set(this.#loaded.keys());
		try {
			for (const name of await readdir(this.#dir)) {
				const match = /^([1-9]\d*)\.jsonl$/.exec(name);
				if (match?.[1] !== undefined) ids.add(Number(match[1]));
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		return [...ids];
	}
}
