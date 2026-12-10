// 记忆（阶段文档 B-5）：把笔记文件（notes.ts）、全文索引（search-index.ts）、附上记录（recall.ts）和对话的原话
// （history.ts）合成一个 Memory。后端启动时建一个，交给 TGA 扩展（工具和发请求前的钩子）和网关（附上记录的请求和推送）。
// 改笔记文件、附上记录和笔记索引的操作排一个队，一个做完再做下一个，不同对话之间也是；对话的索引另排一个队。
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { Message } from "@earendil-works/pi-ai";
import type { Cursor, EntryId, EntryRecord, Page } from "@earendil-works/pi-durable";
import { removeLeftoverTempsIn } from "../../shared/atomic-write.ts";
import { isCompactionSummary } from "../compaction-summary.ts";
import {
	BACKFILL_BATCH,
	entryTitle,
	type HistoryStretch,
	indexedMessage,
	latestEntries,
	type ReadCommit,
	readStretch,
	snippet,
} from "./history.ts";
import {
	byScope,
	minuteText,
	type Note,
	NoteFiles,
	type NoteScope,
	normalizeContent,
	noteMeta,
	notesOf,
	replacingNote,
	scopeFromKey,
	scopeKey,
	withNote,
	withoutNote,
} from "./notes.ts";
import {
	ATTACH_LIMIT,
	type AttachChange,
	type AttachedNote,
	AttachedRecords,
	type AttachRecord,
	userText,
	withAttached,
} from "./recall.ts";
import {
	type HistoryFilter,
	type IndexedMessage,
	MAX_QUERY_TERMS,
	type NoteHit,
	queryTerms,
	SearchIndex,
} from "./search-index.ts";

/** 记一条笔记后，最多列出这么多条相似的旧笔记。 */
const SIMILAR_LIMIT = 3;

/** 找新消息的条目编号时，最多往前读几页（每页 50 条）。 */
const ENTRY_PAGES = 4;

/** 谁在写：哪个对话、正在回答的用户消息（条目编号，找不到时没有）、后端的时钟（毫秒）。来源由它生成，模型改不了。 */
export type Writer = { readonly conversationId: number; readonly entryId?: number; readonly time: number };

/** 记一条的结果：记下了（附上相似的旧笔记），或者同一范围里已有内容完全相同的一条、没有再记。 */
export type AddOutcome =
	| { readonly kind: "added"; readonly note: Note; readonly similar: readonly Note[] }
	| { readonly kind: "duplicate"; readonly note: Note };

/** 改一条的结果：改了（previous 是改之前的内容），或者内容和原来一样、没有改。 */
export type EditOutcome =
	| { readonly kind: "edited"; readonly note: Note; readonly previous: string }
	| { readonly kind: "unchanged"; readonly note: Note };

/** 给 CLI 看的一条附上的笔记：编号和内容。 */
export type AttachedNoteView = { readonly id: string; readonly content: string };

/** 一条用户消息现在附着的笔记（空的表示不再附任何笔记），通知正在看这个对话的 CLI。 */
export type AttachedEvent = {
	readonly conversationId: number;
	readonly entryId: number;
	readonly notes: readonly AttachedNoteView[];
};

/** 搜对话的一条结果：消息、它所在对话的标题、时间（按系统时区写到分钟）、一段原文。 */
export type HistoryHit = {
	readonly message: IndexedMessage;
	readonly title: string;
	readonly when: string;
	readonly snippet: string;
};

/** 从新到旧读一页这个对话的条目（发请求前的钩子用 pi-durable 的 HookApi.entries 实现）。 */
export type EntryPages = (cursor: Cursor | undefined) => Promise<Page<EntryRecord, Cursor>>;

/** 数据目录里放记忆的目录。 */
export function memoryDir(dataDir: string): string {
	return join(dataDir, "memory");
}

/** 分数不到第一名一半的不要（阶段文档 B-5 的 6.2、6.4）：hits 已按分数从高到低排好。 */
function closeToTop(hits: readonly NoteHit[]): NoteHit[] {
	const top = hits[0]?.score ?? 0;
	return hits.filter((hit) => hit.score >= top / 2);
}

/** 按字面查时的关键词：按空白拆开，去重，最多 MAX_QUERY_TERMS 个。 */
function literalKeywords(query: string): string[] {
	return [...new Set(query.split(/\s+/u).filter((word) => word !== ""))].slice(0, MAX_QUERY_TERMS);
}

/** 笔记找不到时给模型的错误。 */
function missing(id: string): Error {
	return new Error(`找不到笔记 ${id}，可能已经删了；用 recall 搜一下`);
}

/** 给 CLI 看的附上的笔记：只要编号和内容。 */
function viewOf(notes: readonly AttachedNote[]): AttachedNoteView[] {
	return notes.map((note) => ({ id: note.id, content: note.content }));
}

/**
 * 按消息的时间找这些用户消息的条目编号：从这个对话最新的条目往前读，最多 ENTRY_PAGES 页。
 * 时间相同的几条（极少见）取最新的那条。找不到的不在结果里。
 */
async function entryIdsByTime(pages: EntryPages, times: ReadonlySet<number>): Promise<Map<number, number>> {
	const found = new Map<number, number>();
	let cursor: Cursor | undefined;
	for (let page = 0; page < ENTRY_PAGES && found.size < times.size; page++) {
		const { items, next } = await pages(cursor);
		for (const entry of items) {
			const timestamp = entry.kind === "pi.user" ? entry.model?.[0]?.timestamp : undefined;
			if (timestamp !== undefined && times.has(timestamp) && !found.has(timestamp)) found.set(timestamp, entry.id);
		}
		if (next === undefined) break;
		cursor = next;
	}
	return found;
}

/**
 * 记忆：笔记文件、全文索引、附上记录、对话的索引和两个队列。用 Memory.open() 建。
 * 每个操作开始前先看一眼要用到的笔记文件有没有被手工改过（refresh），改过的重新读、重建它的索引；
 * 手工删掉的笔记，同时从附上记录里清掉。
 */
export class Memory {
	readonly #files: NoteFiles;
	readonly #index: SearchIndex;
	readonly #records: AttachedRecords;
	readonly #timeZone: string;
	readonly #log: (line: string) => void;
	readonly #listeners = new Set<(event: AttachedEvent) => void>();
	#queue: Promise<unknown> = Promise.resolve();
	/** 对话的索引（补索引、搜对话）另排一个队：第一次补可能要一阵子，不挡自动附上和记笔记。 */
	#historyQueue: Promise<unknown> = Promise.resolve();
	/** 后台补对话的索引；没在补时是已完成的 Promise。 */
	#background: Promise<void> = Promise.resolve();
	/** 后端在关闭：补对话的索引补完这一批就停。 */
	#closing = false;

	private constructor(dir: string, index: SearchIndex, log: (line: string) => void) {
		this.#files = new NoteFiles(dir, log);
		this.#index = index;
		this.#records = new AttachedRecords(join(dir, "attached"), log);
		this.#timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
		this.#log = log;
	}

	/**
	 * 打开数据目录里的记忆：建 memory/（只有自己能进，0700），删掉 memory/ 和它下面 conversations/、attached/ 里
	 * 上次没写完的临时文件，打开全文索引（不能用时删掉重建），读一遍所有笔记文件，大小和修改时间和索引里记的不同的
	 * （包括后端停着时被手工改过的）重建索引，手工删掉的从附上记录里清掉。
	 * 来源里的时间按后端的系统时区写，启动时读一次，和时间标记一样。只在拿到单实例锁以后调用。
	 */
	static async open(dataDir: string, log: (line: string) => void): Promise<Memory> {
		const dir = memoryDir(dataDir);
		await mkdir(dir, { recursive: true, mode: 0o700 });
		for (const sub of [dir, join(dir, "conversations"), join(dir, "attached")]) await removeLeftoverTempsIn(sub, log);
		const index = SearchIndex.open(join(dir, "index.db"), log);
		const memory = new Memory(dir, index, log);
		try {
			await memory.#queued(() => memory.#refresh("all"));
		} catch (error) {
			index.close();
			throw error;
		}
		return memory;
	}

	/** 关掉全文索引。可以重复调用；之后不能再用这个 Memory。 */
	close(): void {
		this.#closing = true;
		this.#index.close();
	}

	/**
	 * 在后台补一次对话的索引（后端启动后调用，read 用 Harness 的只读提交）。补进了消息时记一行日志，写明多少条、
	 * 用了多久；出错时记一行（后端正在关闭时不记）。不等它补完就返回。
	 */
	startBackfill(read: ReadCommit): void {
		const started = performance.now();
		this.#background = this.backfill(read).then(
			(added) => {
				if (added === 0) return;
				const seconds = ((performance.now() - started) / 1000).toFixed(1);
				this.#log(`对话的索引补好了：收进 ${added} 条消息，用了 ${seconds} 秒`);
			},
			(error: unknown) => {
				if (!this.#closing) {
					this.#log(`补对话的索引时出错：${error instanceof Error ? error.message : String(error)}`);
				}
			},
		);
	}

	/** 后端开始关闭时调用：正在补的对话索引补完这一批就停，等它停下。之后再搜对话，只搜已经补进来的。 */
	async stopBackground(): Promise<void> {
		this.#closing = true;
		await this.#background;
	}

	/**
	 * 补对话的索引（6.3）：所有对话里还没收进来的用户消息和回答，收进索引。同一时间只补一次，后来的等前面的补完。
	 * 先在一次只读提交里读出每个对话最新的条目编号，和补到的位置一样的不扫；要补的每次读 BACKFILL_BATCH 条（一次只读提交），
	 * 写进索引（连同补到的位置，在一个事务里），再让出事件循环。条目按它自己的对话编号收，别的对话的不收。
	 * 返回这次收进了多少条消息。
	 */
	backfill(read: ReadCommit): Promise<number> {
		return this.#historyQueued(async () => {
			let added = 0;
			for (const { conversationId, latest } of await read((tx) => latestEntries(tx))) {
				if (this.#closing) break;
				let progress = this.#index.historyProgress(conversationId);
				while (progress < latest && !this.#closing) {
					const page = await read((tx) =>
						tx.scanEntries(
							{ conversationId, minEntryId: (progress + 1) as EntryId, order: "ascending" },
							BACKFILL_BATCH,
						),
					);
					const last = page.items.at(-1);
					if (last === undefined) break;
					const own = page.items.filter((entry) => entry.conversationId === conversationId);
					const messages = own.flatMap((entry) => indexedMessage(entry) ?? []);
					const title =
						this.#index.historyTitle(conversationId) === ""
							? (own.map(entryTitle).find((item) => item !== undefined) ?? "")
							: "";
					this.#index.addMessages(messages, { conversationId, lastEntryId: last.id, title });
					added += messages.length;
					progress = last.id;
					await setImmediate();
				}
			}
			return added;
		});
	}

	/**
	 * 搜对话（recall 的 search_history）：先补索引，再切词按 BM25 查；一条也没有时按字面再查一次（关键词按空白拆开）。
	 * filter 是只搜一个对话、去掉正在回答的这一问；最多 limit 条。每条带上对话的标题、按系统时区写的时间和一段原文。
	 */
	async searchHistory(query: string, filter: HistoryFilter, limit: number, read: ReadCommit): Promise<HistoryHit[]> {
		await this.backfill(read);
		return this.#historyQueued(async () => {
			const terms = queryTerms(query);
			let found = this.#index.searchMessages(terms, filter, limit);
			let needles = terms;
			if (found.length === 0) {
				needles = literalKeywords(query);
				found = this.#index.literalMessages(needles, filter, limit);
			}
			return found.map((message) => ({
				message,
				title: this.#index.historyTitle(message.conversationId),
				when: minuteText(message.time, this.#timeZone),
				snippet: snippet(message.content, needles),
			}));
		});
	}

	/** 看前后文（recall 的 read_history），见 history.ts 的 readStretch()；时间按系统时区写。 */
	readHistory(read: ReadCommit, entryId: number, before: number, after: number): Promise<HistoryStretch> {
		return readStretch(read, entryId, before, after, this.#timeZone);
	}

	/** 有新的附上记录、或者删笔记让某条记录变了时调用 listener（网关推送给 CLI）。返回取消的函数。 */
	onAttached(listener: (event: AttachedEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/**
	 * 记一条（content 已经整理好、检查过长度）：先看同一范围里有没有内容完全相同的（空白合并以后比），有就不记；
	 * 没有就加在文件末尾，来源是"记"，再在同一范围里找相似的旧笔记（最多 SIMILAR_LIMIT 条，分数不到第一名一半的不要）。
	 */
	addNote(scope: NoteScope, content: string, id: string, writer: Writer): Promise<AddOutcome> {
		return this.#queued(async () => {
			await this.#refresh([scope]);
			const file = this.#files.file(scope);
			const same = notesOf(file).find((note) => normalizeContent(note.content) === content);
			if (same !== undefined) return { kind: "duplicate", note: same };
			const note: Note = { id, scope, content, sources: [{ kind: "记", ...this.#source(writer) }] };
			const stamp = await this.#files.write(withNote(file, note));
			this.#index.putNote(scopeKey(scope), note, stamp);
			const others = this.#index
				.searchNotes(queryTerms(content), [scopeKey(scope)], SIMILAR_LIMIT + 1)
				.filter((hit) => hit.id !== id);
			const similar = closeToTop(others)
				.slice(0, SIMILAR_LIMIT)
				.flatMap((hit) => this.#files.find(hit.id) ?? []);
			return { kind: "added", note, similar };
		});
	}

	/** 改一条：内容整条换掉，位置和范围不变，来源加一项"改"。可以改任何范围的笔记。内容和原来一样时不写文件。 */
	editNote(id: string, content: string, writer: Writer): Promise<EditOutcome> {
		return this.#queued(async () => {
			await this.#refresh("all");
			const note = this.#files.find(id);
			if (note === undefined) throw missing(id);
			if (note.content === content) return { kind: "unchanged", note };
			const file = this.#files.file(note.scope);
			if (file === undefined) throw missing(id);
			const edited: Note = { ...note, content, sources: [...note.sources, { kind: "改", ...this.#source(writer) }] };
			const stamp = await this.#files.write(replacingNote(file, edited));
			this.#index.putNote(scopeKey(note.scope), edited, stamp);
			return { kind: "edited", note: edited, previous: note.content };
		});
	}

	/**
	 * 删一条：从文件里删掉它的两行（手写的是一行），从全文索引里删掉，再从各对话的附上记录里清掉。
	 * 可以删任何范围的笔记。返回删掉的那条。
	 */
	deleteNote(id: string): Promise<Note> {
		return this.#queued(async () => {
			await this.#refresh("all");
			const note = this.#files.find(id);
			if (note === undefined) throw missing(id);
			const file = this.#files.file(note.scope);
			if (file === undefined) throw missing(id);
			const stamp = await this.#files.write(withoutNote(file, id));
			this.#index.deleteNote(scopeKey(note.scope), id, stamp);
			await this.#purge(new Set([id]));
			return note;
		});
	}

	/**
	 * 搜笔记（recall 的 search_notes）：scopes 为 undefined 时搜全部范围。先切词按 BM25 查；一条也没有时按字面再查一次：
	 * 关键词按空白拆开，每一段在原文里找，按命中了几段排序。最多 limit 条。
	 */
	searchNotes(query: string, scopes: readonly NoteScope[] | undefined, limit: number): Promise<Note[]> {
		return this.#queued(async () => {
			await this.#refresh(scopes ?? "all");
			const keys = scopes?.map(scopeKey);
			let hits = this.#index.searchNotes(queryTerms(query), keys, limit);
			if (hits.length === 0) hits = this.#index.literalNotes(literalKeywords(query), keys, limit);
			return hits.flatMap((hit) => this.#files.find(hit.id) ?? []);
		});
	}

	/**
	 * 自动附上（阶段文档 B-5 的 6.4），发请求前的钩子调用：返回附上了笔记的消息，只用于这一次请求。
	 * - 每条用户消息（压缩摘要除外）按时间找它的附上记录：有记录的照原样附上；没有记录、又在最后一条回答之后的
	 *   （这次要回应的新消息，包括回答中途插进来的），就去找、写记录、再附上；在之前的（B-5 以前的旧消息）不附。
	 * - 找：用这条消息的文字，在全局和本对话的笔记里按 BM25 找，去掉上下文里已经附过的，分数不到第一名一半的不要，
	 *   最多 ATTACH_LIMIT 条。只查索引，不按字面补查。新消息的条目编号用 pages 从最新的条目往前找。
	 * 出错时（比如索引坏了、写不了文件）记一行日志，这次请求不附笔记，回答照常进行。
	 */
	async attach(conversationId: number, messages: readonly Message[], pages: EntryPages): Promise<readonly Message[]> {
		try {
			return await this.#queued(() => this.#attach(conversationId, messages, pages));
		} catch (error) {
			this.#log(
				`对话 ${conversationId} 附上笔记时出错，这次请求不附：${error instanceof Error ? error.message : String(error)}`,
			);
			return messages;
		}
	}

	/** attach() 在队列里做的部分。 */
	async #attach(conversationId: number, messages: readonly Message[], pages: EntryPages): Promise<readonly Message[]> {
		// 先跟上手工改动：全局和本对话的笔记文件里手工删掉的，要先从附上记录里清掉，再照记录附上。
		await this.#refresh(["global", conversationId]);
		const records = await this.#records.load(conversationId);
		const lastAnswer = messages.findLastIndex((message) => message.role === "assistant");
		const shown = new Set<string>();
		const fresh: number[] = [];
		for (const [index, message] of messages.entries()) {
			if (message.role !== "user" || isCompactionSummary(message)) continue;
			const record = records.get(message.timestamp);
			if (record !== undefined) for (const note of record.notes) shown.add(note.id);
			else if (index > lastAnswer && !fresh.includes(message.timestamp)) fresh.push(message.timestamp);
		}
		if (fresh.length > 0) {
			const entryIds = await entryIdsByTime(pages, new Set(fresh));
			for (const time of fresh) {
				const message = messages.find((item) => item.role === "user" && item.timestamp === time);
				if (message?.role !== "user") continue;
				const notes = this.#attachable(userText(message), conversationId, shown);
				for (const note of notes) shown.add(note.id);
				const entryId = entryIds.get(time);
				const record: AttachRecord = { time, ...(entryId === undefined ? {} : { entryId }), notes };
				await this.#records.append(conversationId, record);
				if (notes.length > 0 && entryId !== undefined)
					this.#emit({ conversationId, entryId, notes: viewOf(notes) });
			}
		}
		return messages.map((message) => {
			if (message.role !== "user" || isCompactionSummary(message)) return message;
			const record = records.get(message.timestamp);
			return record === undefined ? message : withAttached(message, record.notes);
		});
	}

	/** 为一条新消息找要附上的笔记，拼好括号里的说明；shown 是上下文里已经附过的笔记的编号。 */
	#attachable(text: string, conversationId: number, shown: ReadonlySet<string>): AttachedNote[] {
		const hits = this.#index
			.searchNotes(queryTerms(text), ["global", scopeKey(conversationId)], ATTACH_LIMIT + shown.size)
			.filter((hit) => !shown.has(hit.id));
		return closeToTop(hits)
			.slice(0, ATTACH_LIMIT)
			.flatMap((hit) => {
				const note = this.#files.find(hit.id);
				return note === undefined
					? []
					: [{ id: note.id, content: note.content, meta: noteMeta(note, conversationId) }];
			});
	}

	/** 给 CLI 的附上记录：这些条目里附上了笔记的，每条的编号和内容。 */
	attachedNotes(
		conversationId: number,
		entryIds: readonly number[],
	): Promise<{ entryId: number; notes: AttachedNoteView[] }[]> {
		return this.#queued(async () => {
			const wanted = new Set(entryIds);
			const items: { entryId: number; notes: AttachedNoteView[] }[] = [];
			for (const record of (await this.#records.load(conversationId)).values()) {
				if (record.entryId !== undefined && wanted.has(record.entryId) && record.notes.length > 0) {
					items.push({ entryId: record.entryId, notes: viewOf(record.notes) });
				}
			}
			return items;
		});
	}

	/** 来源的一项（除了"记"或"改"本身）：对话、条目、按系统时区写到分钟的时间。 */
	#source(writer: Writer) {
		return {
			conversationId: writer.conversationId,
			...(writer.entryId === undefined ? {} : { entryId: writer.entryId }),
			time: minuteText(writer.time, this.#timeZone),
		};
	}

	/**
	 * 让内存里的笔记和全文索引跟上磁盘上的笔记文件："all" 是所有的文件（加上索引里记着、文件可能已经被删掉的范围），
	 * 否则只看给定的范围，加上 NoteFiles 因为给定的文件变了、一起重新读过的别的文件（手工挪笔记时）。
	 * 每个范围都拿索引里记的大小和修改时间和文件现在的比，不一样就整个重建它的索引：
	 * 后端启动时大多一样，不用重建；上次写完文件、更新索引时出了错，这里也能补上。读不了的文件不动它的索引。
	 * 重建时索引里有、文件里没有了的笔记（手工删掉的），从附上记录里清掉。
	 */
	async #refresh(which: "all" | readonly NoteScope[]): Promise<void> {
		let scopes: readonly NoteScope[];
		if (which === "all") {
			const all = new Set((await this.#files.scopes()).map(scopeKey));
			for (const key of this.#index.stampedScopes()) all.add(key);
			scopes = [...all]
				.flatMap((key) => {
					const scope = scopeFromKey(key);
					return scope === undefined ? [] : [scope];
				})
				.sort(byScope);
		} else {
			scopes = which;
		}
		const reread = await this.#files.refresh(scopes);
		const asked = new Set(scopes.map(scopeKey));
		const removed = new Set<string>();
		for (const scope of [...scopes, ...reread.filter((item) => !asked.has(scopeKey(item)))]) {
			const state = this.#files.state(scope);
			const key = scopeKey(scope);
			if (state === undefined || this.#index.fileStamp(key) === state.stamp) continue;
			const now = new Set(state.notes.map((note) => note.id));
			for (const { id } of this.#index.notesOf(key)) if (!now.has(id)) removed.add(id);
			this.#index.replaceScope(key, state.notes, state.stamp);
		}
		// 编号从一个文件挪到了另一个文件（比如开发者把一条剪切过去）的，不算删掉。
		for (const id of removed) if (this.#files.find(id) !== undefined) removed.delete(id);
		if (removed.size > 0) await this.#purge(removed);
	}

	/** 从各对话的附上记录里清掉这些笔记，变了的记录通知 CLI。 */
	async #purge(ids: ReadonlySet<string>): Promise<void> {
		const changes: AttachChange[] = await this.#records.purge(ids);
		for (const { conversationId, record } of changes) {
			if (record.entryId !== undefined) {
				this.#emit({ conversationId, entryId: record.entryId, notes: viewOf(record.notes) });
			}
		}
	}

	/** 通知所有监听者；监听者出错不影响别的监听者和记忆本身。 */
	#emit(event: AttachedEvent): void {
		for (const listener of this.#listeners) {
			try {
				listener(event);
			} catch (error) {
				this.#log(`推送附上记录时出错：${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}

	/** 排队执行：前一个操作做完（不管成败）再开始这一个。 */
	#queued<T>(work: () => Promise<T>): Promise<T> {
		const run = this.#queue.then(work);
		this.#queue = run.catch(() => {});
		return run;
	}

	/** 对话的索引那边的队列，同 #queued()。 */
	#historyQueued<T>(work: () => Promise<T>): Promise<T> {
		const run = this.#historyQueue.then(work);
		this.#historyQueue = run.catch(() => {});
		return run;
	}
}
