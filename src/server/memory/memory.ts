// 记忆（阶段文档 B-5）：把笔记文件（notes.ts）、全文索引（search-index.ts）、附上记录（recall.ts）和对话的原话
// （history.ts）合成一个 Memory。后端启动时建一个，交给 TGA 扩展（工具和发请求前的钩子）和网关（附上记录的请求和推送）。
// 改笔记文件、附上记录和笔记索引的操作排一个队，一个做完再做下一个，不同对话之间也是；对话的索引另排一个队。
// 笔记的向量（B-5b）：向量器在后台加载好以后，自动附上、搜笔记、记一条后列出相似的改用打分（scoring.ts）；
// 向量跟着笔记走（记、改当场算，手工改了的在后台补算，删了的一起删）。向量器没有或出错时，三处照 B-5 的关键词。
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { Message } from "@earendil-works/pi-ai";
import type { Cursor, EntryId, EntryRecord, Page } from "@earendil-works/pi-durable";
import { removeLeftoverTempsIn } from "../../shared/atomic-write.ts";
import { collapseSpaces } from "../../shared/text.ts";
import { minuteText, SYSTEM_TIME_ZONE } from "../../shared/time-parts.ts";
import { isCompactionSummary } from "../compaction-summary.ts";
import type { ReadCommit } from "../storage.ts";
import { DIMENSIONS, type EmbedKind, type Vectorizer } from "./embedder.ts";
import {
	BACKFILL_BATCH,
	entryTitle,
	type HistoryStretch,
	indexedMessage,
	latestEntries,
	readStretch,
	snippet,
	type TitleFor,
} from "./history.ts";
import {
	byScope,
	type Note,
	NoteFiles,
	type NoteScope,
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
import { ATTACH_MIN_SCORE, KEYWORD_CANDIDATES, rank, type Scored, SIMILAR_MIN_SCORE } from "./scoring.ts";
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

/** 怎么拿到向量器（B-5b）：后端开始监听以后在后台调用；signal 在后端关闭时触发（中止下载模型文件）。 */
export type VectorizerLoader = (signal: AbortSignal) => Promise<Vectorizer>;

/** 笔记内容的哈希：存向量时一起记下，内容变了就知道向量要重算。 */
function contentHash(content: string): string {
	return createHash("sha256").update(content).digest("hex");
}

/** 错误的说明，写日志用。 */
function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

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

/**
 * 搜对话的一条结果：消息、它所在对话的标题、时间（按系统时区写到分钟）、一段原文。标题是索引里存的第一条用户消息的开头；
 * recall 写结果时再换成 Router 起的标题（有的话，阶段文档 C-2 的 6.4）。
 */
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
	readonly #log: (line: string) => void;
	readonly #listeners = new Set<(event: AttachedEvent) => void>();
	#queue: Promise<unknown> = Promise.resolve();
	/** 对话的索引（补索引、搜对话）另排一个队：第一次补可能要一阵子，不挡自动附上和记笔记。 */
	#historyQueue: Promise<unknown> = Promise.resolve();
	/** 后台补对话的索引；没在补时是已完成的 Promise。 */
	#background: Promise<void> = Promise.resolve();
	/** 后端在关闭：补对话的索引补完这一批就停，补算笔记的向量算完这一条就停。 */
	#closing = false;
	/** 向量器（B-5b）；还没加载好、加载失败、关闭以后、或者没给（测试）时为 undefined，三处照 B-5 的关键词。 */
	#vectorizer: Vectorizer | undefined;
	/** 内存里笔记的向量：编号 → 算的时候内容的哈希和向量。只放和现在的内容对得上的。 */
	readonly #vectors = new Map<string, { readonly hash: string; readonly vector: Float32Array }>();
	/** 要在后台补算向量的笔记的编号。 */
	readonly #pendingVectors = new Set<string>();
	/** 后台在加载向量器、补算笔记的向量；没在做时是已完成的 Promise。 */
	#vectorWork: Promise<void> = Promise.resolve();
	/** 补算的循环正在跑。 */
	#filling = false;
	/** 后端关闭时触发：中止向量器的加载（主要是下载模型文件）。 */
	readonly #stop = new AbortController();

	private constructor(dir: string, index: SearchIndex, log: (line: string) => void) {
		this.#files = new NoteFiles(dir, log);
		this.#index = index;
		this.#records = new AttachedRecords(join(dir, "attached"), log);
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
			await memory.queued(() => memory.#refresh("all"));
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

	/**
	 * 后端开始关闭时调用：正在补的对话索引补完这一批就停；向量器还在加载的中止下载，补算笔记的向量算完这一条就停；
	 * 等它们停下，再释放向量器。之后再搜对话，只搜已经补进来的；三处照关键词。
	 */
	async stopBackground(): Promise<void> {
		this.#closing = true;
		this.#stop.abort();
		await this.#background;
		await this.vectorsIdle();
		const vectorizer = this.#vectorizer;
		this.#vectorizer = undefined;
		try {
			await vectorizer?.close();
		} catch (error) {
			this.#log(`释放向量模型时出错：${messageOf(error)}`);
		}
	}

	/**
	 * 在后台准备向量器（B-5b 的 6.9，后端开始监听以后调用），不等它就返回；vectorsIdle() 等它。load 给出向量器以后，
	 * 在队列里读出索引里存着的笔记的向量（模型的名字变了就先清空），对上现在的笔记：还没有向量、或者内容变了的，
	 * 在后台一条一条补算。好了记一行日志；加载失败也记一行，这次运行三处照关键词。
	 */
	startVectors(load: VectorizerLoader): void {
		const started = performance.now();
		this.#vectorWork = (async () => {
			let vectorizer: Vectorizer;
			try {
				vectorizer = await load(this.#stop.signal);
			} catch (error) {
				if (!this.#closing) this.#log(`向量模型用不了，这次运行照关键词找笔记：${messageOf(error)}`);
				return;
			}
			if (this.#closing) {
				await vectorizer.close();
				return;
			}
			let pending: number;
			try {
				pending = await this.queued(async () => {
					if (this.#index.vectorModel() !== vectorizer.model) this.#index.resetVectors(vectorizer.model);
					for (const { id, hash, vector } of this.#index.noteVectors()) {
						if (vector.length === DIMENSIONS) this.#vectors.set(id, { hash, vector });
					}
					this.#vectorizer = vectorizer;
					await this.#refresh("all");
					for (const scope of await this.#files.scopes()) this.#checkVectors(this.#files.notes(scope));
					return this.#pendingVectors.size;
				});
			} catch (error) {
				this.#vectorizer = undefined;
				this.#vectors.clear();
				await vectorizer.close();
				this.#log(`读取笔记的向量时出错，这次运行照关键词找笔记：${messageOf(error)}`);
				return;
			}
			const seconds = ((performance.now() - started) / 1000).toFixed(1);
			this.#log(`向量模型准备好了，用了 ${seconds} 秒${pending > 0 ? `；${pending} 条笔记的向量在后台补算` : ""}`);
			this.#kickFill();
		})().catch((error: unknown) => {
			// 意料之外的错（比如关闭向量器时出错）：记下来，不让关闭时等它的地方跟着出错
			this.#log(`准备向量模型时出错：${messageOf(error)}`);
		});
	}

	/** 等后台的向量工作（加载向量器、补算笔记的向量）都做完。关闭时用，测试也用。 */
	async vectorsIdle(): Promise<void> {
		let current: Promise<void>;
		do {
			current = this.#vectorWork;
			await current;
		} while (current !== this.#vectorWork);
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
				when: minuteText(message.time, SYSTEM_TIME_ZONE),
				snippet: snippet(message.content, needles),
			}));
		});
	}

	/** 看前后文（recall 的 read_history），见 history.ts 的 readStretch()；时间按系统时区写，标题用 titleFor 取。 */
	readHistory(
		read: ReadCommit,
		entryId: number,
		before: number,
		after: number,
		titleFor?: TitleFor,
	): Promise<HistoryStretch> {
		return readStretch(read, entryId, before, after, SYSTEM_TIME_ZONE, titleFor);
	}

	/** 有新的附上记录、或者删笔记让某条记录变了时调用 listener（网关推送给 CLI）。返回取消的函数。 */
	onAttached(listener: (event: AttachedEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/**
	 * 记一条（content 已经整理好、检查过长度）：先看同一范围里有没有内容完全相同的（空白合并以后比），有就不记；
	 * 编号 id 已经被别的笔记占用（任何范围）时报错、不写文件；
	 * 没有就加在文件末尾，来源是"记"，当场算它的向量，再找相似的旧笔记，最多 SIMILAR_LIMIT 条（B-5b 的 6.7）：
	 * 有向量时在全局和写它的对话的笔记里按打分找，分数到 SIMILAR_MIN_SCORE 的才列；没有向量时照 B-5，
	 * 只在同一范围里按 BM25 找，分数不到第一名一半的不要。
	 */
	addNote(scope: NoteScope, content: string, id: string, writer: Writer): Promise<AddOutcome> {
		// 找相似的看全局和写它的对话（新笔记的范围是其中之一），先让这两个文件都跟上磁盘
		const nearby: NoteScope[] = scope === "global" ? ["global", writer.conversationId] : ["global", scope];
		return this.queued(async () => {
			await this.#refresh(nearby);
			const file = this.#files.file(scope);
			const same = notesOf(file).find((note) => collapseSpaces(note.content) === content);
			if (same !== undefined) return { kind: "duplicate", note: same };
			// 编号来自任务号；数据库换回更早的备份以后，任务号会重新用到，编号可能撞上后来才有的笔记（全仓审阅第 1 项）。
			// 撞上了不写：同一个文件里两条同号的，改和删会一起动。模型再调用一次就是新的任务号。
			if (this.#files.find(id) !== undefined) {
				throw new Error(`编号 ${id} 已经有一条别的笔记，这次没有记；再调用一次 note 重新记`);
			}
			const note: Note = { id, scope, content, sources: [{ kind: "记", ...this.#source(writer) }] };
			const stamp = await this.#files.write(withNote(file, note));
			this.#index.putNote(scopeKey(scope), note, stamp);
			const vector = await this.#embedNote(note);
			let similarIds: string[];
			if (vector === undefined) {
				const others = this.#index
					.searchNotes(queryTerms(content), [scopeKey(scope)], SIMILAR_LIMIT + 1)
					.filter((hit) => hit.id !== id);
				similarIds = closeToTop(others)
					.slice(0, SIMILAR_LIMIT)
					.map((hit) => hit.id);
			} else {
				similarIds = this.#ranked(vector, content, nearby, (other) => other.id !== id)
					.filter((hit) => hit.score >= SIMILAR_MIN_SCORE)
					.slice(0, SIMILAR_LIMIT)
					.map((hit) => hit.id);
			}
			const similar = similarIds.flatMap((other) => this.#files.find(other) ?? []);
			return { kind: "added", note, similar };
		});
	}

	/**
	 * 改一条：内容整条换掉，位置和范围不变，来源加一项"改"，当场重算它的向量。可以改任何范围的笔记。
	 * 内容和原来一样时不写文件。
	 */
	editNote(id: string, content: string, writer: Writer): Promise<EditOutcome> {
		return this.queued(async () => {
			await this.#refresh("all");
			const note = this.#files.find(id);
			if (note === undefined) throw missing(id);
			if (note.content === content) return { kind: "unchanged", note };
			const file = this.#files.file(note.scope);
			if (file === undefined) throw missing(id);
			const edited: Note = { ...note, content, sources: [...note.sources, { kind: "改", ...this.#source(writer) }] };
			const stamp = await this.#files.write(replacingNote(file, edited));
			this.#index.putNote(scopeKey(note.scope), edited, stamp);
			await this.#embedNote(edited);
			return { kind: "edited", note: edited, previous: note.content };
		});
	}

	/**
	 * 删一条：从文件里删掉它的两行（手写的是一行），从全文索引里删掉（连同它的向量），再从各对话的附上记录里清掉。
	 * 可以删任何范围的笔记。返回删掉的那条。某个对话的记录没清成（读写不了、后端中途退出）不算删除失败：
	 * 那个对话的记录下次用到时会按现有的笔记核对（#recordsOf()），不会再把删掉的发给模型。
	 */
	deleteNote(id: string): Promise<Note> {
		return this.queued(async () => {
			await this.#refresh("all");
			const note = this.#files.find(id);
			if (note === undefined) throw missing(id);
			const file = this.#files.file(note.scope);
			if (file === undefined) throw missing(id);
			const stamp = await this.#files.write(withoutNote(file, id));
			this.#index.deleteNote(scopeKey(note.scope), id, stamp);
			this.#vectors.delete(id);
			this.#pendingVectors.delete(id);
			await this.#purge(new Set([id]));
			return note;
		});
	}

	/**
	 * 搜笔记（recall 的 search_notes）：scopes 为 undefined 时搜全部范围，最多 limit 条。有向量时把范围里的笔记
	 * 按打分排，只要分数大于 0 的（B-5b 的 6.6）；没有向量时照 B-5，切词按 BM25 查。一条也没有时按字面再查一次：
	 * 关键词按空白拆开，每一段在原文里找，按命中了几段排序。
	 */
	searchNotes(query: string, scopes: readonly NoteScope[] | undefined, limit: number): Promise<Note[]> {
		return this.queued(async () => {
			await this.#refresh(scopes ?? "all");
			const keys = scopes?.map(scopeKey);
			const vector = await this.textVector(query, "query");
			let ids: string[];
			if (vector === undefined) {
				ids = this.#index.searchNotes(queryTerms(query), keys, limit).map((hit) => hit.id);
			} else {
				const within = scopes ?? (await this.#files.scopes());
				ids = this.#ranked(vector, query, within, () => true)
					.slice(0, limit)
					.map((hit) => hit.id);
			}
			if (ids.length === 0) ids = this.#index.literalNotes(literalKeywords(query), keys, limit).map((hit) => hit.id);
			return ids.flatMap((id) => this.#files.find(id) ?? []);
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
			return await this.queued(() => this.#attach(conversationId, messages, pages));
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
		const records = await this.#recordsOf(conversationId);
		// 这次新写的记录：records 可能是去掉了几条笔记的副本，新写的不一定在里面。
		const added = new Map<number, AttachRecord>();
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
				const notes = await this.#attachable(userText(message), conversationId, shown);
				for (const note of notes) shown.add(note.id);
				const entryId = entryIds.get(time);
				const record: AttachRecord = { time, ...(entryId === undefined ? {} : { entryId }), notes };
				await this.#records.append(conversationId, record);
				added.set(time, record);
				if (notes.length > 0 && entryId !== undefined)
					this.#emit({ conversationId, entryId, notes: viewOf(notes) });
			}
		}
		return messages.map((message) => {
			if (message.role !== "user" || isCompactionSummary(message)) return message;
			const record = records.get(message.timestamp) ?? added.get(message.timestamp);
			return record === undefined ? message : withAttached(message, record.notes);
		});
	}

	/**
	 * 一个对话的附上记录，里面不带已经删掉的笔记。这个进程里第一次用到、或者上次没清成时，按现有的笔记核对一遍
	 * （全仓审阅第 3 项）：上次删笔记时后端中途退出、记录文件一时读写不了，或者索引重建以后比不出手工删掉的，
	 * 记录里都会留着删掉的笔记。按编号找不到的：
	 * - 笔记文件都读得了，就是删了，从这个对话的记录里清掉、写回文件，以后不再核对；
	 * - 有笔记文件读不了，它可能就在那个文件里，不能当成删了：这一次不发它，记录不动，下次再核对；
	 * - 清的时候写不了记录文件：这一次同样不发它，下次再清。
	 * 找得到的照记录里当时的原文附上，改过的、挪到别的文件的都不动。
	 */
	async #recordsOf(conversationId: number): Promise<ReadonlyMap<number, AttachRecord>> {
		const records = await this.#records.load(conversationId);
		if (this.#records.checked(conversationId)) return records;
		// 按编号在所有笔记文件里找，先让它们都跟上磁盘
		await this.#refresh("all");
		const gone = new Set<string>();
		for (const { notes } of records.values()) {
			for (const { id } of notes) if (this.#files.find(id) === undefined) gone.add(id);
		}
		const left = () => [...records.values()].some(({ notes }) => notes.some(({ id }) => gone.has(id)));
		if (gone.size > 0 && !this.#files.anyUnreadable()) await this.#purge(gone, conversationId);
		if (!left()) {
			this.#records.markChecked(conversationId);
			return records;
		}
		return new Map(
			[...records].map(([time, record]) => [
				time,
				{ ...record, notes: record.notes.filter(({ id }) => !gone.has(id)) },
			]),
		);
	}

	/**
	 * 为一条新消息找要附上的笔记，拼好括号里的说明；shown 是上下文里已经附过的笔记的编号，不再附。只找全局和本对话的。
	 * 有向量时按打分，分数到 ATTACH_MIN_SCORE 的按分数取前 ATTACH_LIMIT 条，一条都不够就不附（B-5b 的 6.5）；
	 * 没有向量时照 B-5：按 BM25 找，分数不到第一名一半的不要。
	 */
	async #attachable(text: string, conversationId: number, shown: ReadonlySet<string>): Promise<AttachedNote[]> {
		const vector = await this.textVector(text, "query");
		let ids: string[];
		if (vector === undefined) {
			const hits = this.#index
				.searchNotes(queryTerms(text), ["global", scopeKey(conversationId)], ATTACH_LIMIT + shown.size)
				.filter((hit) => !shown.has(hit.id));
			ids = closeToTop(hits)
				.slice(0, ATTACH_LIMIT)
				.map((hit) => hit.id);
		} else {
			ids = this.#ranked(vector, text, ["global", conversationId], (note) => !shown.has(note.id))
				.filter((hit) => hit.score >= ATTACH_MIN_SCORE)
				.slice(0, ATTACH_LIMIT)
				.map((hit) => hit.id);
		}
		return ids.flatMap((id) => {
			const note = this.#files.find(id);
			return note === undefined
				? []
				: [{ id: note.id, content: note.content, meta: noteMeta(note, conversationId) }];
		});
	}

	/**
	 * 按打分（scoring.ts）给这些范围里的笔记排序：vector 是这段文字的向量，关键词分用 text 切词后 BM25 的前
	 * KEYWORD_CANDIDATES 条；keep 筛掉不要的。只要分数大于 0 的，从高到低。读不了的笔记文件里的笔记不参加。
	 */
	#ranked(vector: Float32Array, text: string, scopes: readonly NoteScope[], keep: (note: Note) => boolean): Scored[] {
		const bm25 = new Map(
			this.#index
				.searchNotes(queryTerms(text), scopes.map(scopeKey), KEYWORD_CANDIDATES)
				.map((hit) => [hit.id, hit.score]),
		);
		const candidates = scopes
			.flatMap((scope) => this.#files.notes(scope))
			.filter(keep)
			.map((note) => ({ id: note.id, vector: this.#vectors.get(note.id)?.vector }));
		return rank(vector, candidates, bm25);
	}

	/** 复用向量器队列，临时文字不存进笔记索引。不可用时这一次照关键词找。 */
	async textVector(text: string, kind: EmbedKind): Promise<Float32Array | undefined> {
		const vectorizer = this.#vectorizer;
		if (vectorizer === undefined) return undefined;
		try {
			return await vectorizer.embed(text, kind);
		} catch (error) {
			if (this.#vectorizer !== undefined) this.#log(`算向量时出错，这一次照关键词找笔记：${messageOf(error)}`);
			return undefined;
		}
	}

	/**
	 * 后台整理用：用已算好的候选向量在全局和来源对话里一起找。关键词单独检索时沿用最高分一半的门槛。
	 * 这两个范围里有笔记文件读不了时抛错，不当成没有旧笔记：整理要凭旧笔记判断新增还是修改，材料不全就该停下
	 * （全仓审阅第 5 项）。文件本来不存在不算读不了。
	 */
	similarNotes(
		content: string,
		vector: Float32Array | undefined,
		conversationId: number,
		minimum: number,
		limit: number,
	): Promise<Note[]> {
		const scopes: NoteScope[] = ["global", conversationId];
		return this.queued(async () => {
			await this.#refresh(scopes);
			for (const scope of scopes) this.#files.file(scope);
			const hits =
				vector === undefined
					? closeToTop(this.#index.searchNotes(queryTerms(content), scopes.map(scopeKey), limit))
					: this.#ranked(vector, content, scopes, () => true).filter((hit) => hit.score >= minimum);
			return hits.slice(0, limit).flatMap(({ id }) => this.#files.find(id) ?? []);
		});
	}

	/**
	 * 记一条、改一条时当场算它的向量，存进索引和内存，返回向量（B-5b 的 6.4）。没有向量器时返回 undefined：
	 * 向量器加载好时会对一遍所有的笔记，到时补算。算的时候出错，记一行日志，留给后台补算。
	 */
	async #embedNote(note: Note): Promise<Float32Array | undefined> {
		this.#vectors.delete(note.id);
		const vectorizer = this.#vectorizer;
		if (vectorizer === undefined) return undefined;
		try {
			const vector = await vectorizer.embed(note.content, "passage");
			this.#storeVector(note.id, contentHash(note.content), vector);
			return vector;
		} catch (error) {
			this.#log(`算笔记 ${note.id} 的向量时出错，留给后台补算：${messageOf(error)}`);
			this.#pendingVectors.add(note.id);
			this.#kickFill();
			return undefined;
		}
	}

	/** 存一条笔记的向量：写进索引，放进内存。维数不对的不存（当作没算出来）。 */
	#storeVector(id: string, hash: string, vector: Float32Array): void {
		if (vector.length !== DIMENSIONS) throw new Error(`向量有 ${vector.length} 维，应有 ${DIMENSIONS} 维`);
		this.#index.putVector(id, hash, vector);
		this.#vectors.set(id, { hash, vector });
		this.#pendingVectors.delete(id);
	}

	/** 这些笔记里，还没有向量、或者内容和算向量时不一样了的，放进待算；旧的向量先不用。 */
	#checkVectors(notes: Iterable<Note>): void {
		for (const note of notes) {
			if (this.#vectors.get(note.id)?.hash === contentHash(note.content)) continue;
			this.#vectors.delete(note.id);
			this.#pendingVectors.add(note.id);
		}
	}

	/** 有要补算的、补算的循环又没在跑时，在后台开始补算（vectorsIdle() 等得到它）。 */
	#kickFill(): void {
		if (this.#filling || this.#vectorizer === undefined || this.#closing || this.#pendingVectors.size === 0) return;
		this.#filling = true;
		const run = this.#fillVectors()
			.catch((error: unknown) => {
				if (!this.#closing) this.#log(`补算笔记的向量时出错，停下了：${messageOf(error)}`);
			})
			.finally(() => {
				this.#filling = false;
				// 循环刚停下时又有新的待算：接着补
				this.#kickFill();
			});
		const before = this.#vectorWork;
		this.#vectorWork = Promise.all([before, run]).then(() => {});
	}

	/**
	 * 后台补算笔记的向量（B-5b 的 6.4）：一次一条，在队列里取出笔记的内容，在队列外算（向量器自己排队，自动附上、
	 * 记笔记最多等这一条），再回到队列里存：内容还没变才存。每条之间让一下事件循环。后端关闭时算完这一条就停。
	 * 补进了向量时记一行日志，写明多少条、用了多久。算某一条出错，记一行日志，跳过它（下次启动再试）。
	 */
	async #fillVectors(): Promise<void> {
		const started = performance.now();
		let done = 0;
		while (!this.#closing) {
			const vectorizer = this.#vectorizer;
			const next = this.#pendingVectors.values().next();
			if (vectorizer === undefined || next.done) break;
			const id = next.value;
			this.#pendingVectors.delete(id);
			const note = await this.queued(async () => this.#files.find(id));
			if (note === undefined) continue;
			let vector: Float32Array;
			try {
				vector = await vectorizer.embed(note.content, "passage");
			} catch (error) {
				if (!this.#closing) this.#log(`补算笔记 ${id} 的向量时出错，先跳过：${messageOf(error)}`);
				continue;
			}
			try {
				await this.queued(async () => {
					const now = this.#files.find(id);
					if (now !== undefined && now.content === note.content)
						this.#storeVector(id, contentHash(now.content), vector);
				});
			} catch (error) {
				if (!this.#closing) this.#log(`存笔记 ${id} 的向量时出错，先跳过：${messageOf(error)}`);
				continue;
			}
			done++;
			await setImmediate();
		}
		if (done > 0 && !this.#closing) {
			const seconds = ((performance.now() - started) / 1000).toFixed(1);
			this.#log(`笔记的向量补好了：${done} 条，用了 ${seconds} 秒`);
		}
	}

	/** 给 CLI 的附上记录：这些条目里附上了笔记的，每条的编号和内容。 */
	attachedNotes(
		conversationId: number,
		entryIds: readonly number[],
	): Promise<{ entryId: number; notes: AttachedNoteView[] }[]> {
		return this.queued(async () => {
			const wanted = new Set(entryIds);
			const items: { entryId: number; notes: AttachedNoteView[] }[] = [];
			for (const record of (await this.#recordsOf(conversationId)).values()) {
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
			time: minuteText(writer.time, SYSTEM_TIME_ZONE),
		};
	}

	/**
	 * 让内存里的笔记和全文索引跟上磁盘上的笔记文件："all" 是所有的文件（加上索引里记着、文件可能已经被删掉的范围），
	 * 否则只看给定的范围，加上 NoteFiles 因为给定的文件变了、一起重新读过的别的文件（手工挪笔记时）。
	 * 每个范围都拿索引里记的大小和修改时间和文件现在的比，不一样就整个重建它的索引：
	 * 后端启动时大多一样，不用重建；上次写完文件、更新索引时出了错，这里也能补上。读不了的文件不动它的索引。
	 * 重建时索引里有、文件里没有了的笔记（手工删掉的），删掉它的向量，从附上记录里清掉；重建了的范围里，
	 * 还没有向量、或者内容变了的笔记，放进待算，在后台补算（B-5b 的 6.4）。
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
		const rebuilt: Note[] = [];
		for (const scope of [...scopes, ...reread.filter((item) => !asked.has(scopeKey(item)))]) {
			const state = this.#files.state(scope);
			const key = scopeKey(scope);
			if (state === undefined || this.#index.fileStamp(key) === state.stamp) continue;
			const now = new Set(state.notes.map((note) => note.id));
			for (const { id } of this.#index.notesOf(key)) if (!now.has(id)) removed.add(id);
			this.#index.replaceScope(key, state.notes, state.stamp);
			rebuilt.push(...state.notes);
		}
		// 编号从一个文件挪到了另一个文件（比如开发者把一条剪切过去）的，不算删掉。
		for (const id of removed) if (this.#files.find(id) !== undefined) removed.delete(id);
		if (removed.size > 0) {
			this.#index.deleteVectors(removed);
			for (const id of removed) {
				this.#vectors.delete(id);
				this.#pendingVectors.delete(id);
			}
			await this.#purge(removed);
		}
		if (this.#vectorizer !== undefined && rebuilt.length > 0) {
			this.#checkVectors(rebuilt);
			this.#kickFill();
		}
	}

	/** 从各对话（only 给了就只是这一个对话）的附上记录里清掉这些笔记，变了的记录通知 CLI。 */
	async #purge(ids: ReadonlySet<string>, only?: number): Promise<void> {
		const changes: AttachChange[] = await this.#records.purge(ids, only);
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

	/** 整批写入与日常工具共用队列。即使中途失败也按磁盘现状刷新，重试时补齐删除和归属变化的附上记录。 */
	changeFiles<T>(scopes: NoteScope[], purge: string[], work: (files: NoteFiles) => Promise<T>): Promise<T> {
		return this.queued(async () => {
			await this.#refresh(scopes);
			try {
				const result = await work(this.#files);
				if (purge.length) await this.#purge(new Set(purge));
				return result;
			} finally {
				this.#files.invalidate(scopes);
				await this.#refresh(scopes);
			}
		});
	}

	/** 排队执行：前一个操作做完（不管成败）再开始这一个。 */
	queued<T>(work: () => Promise<T>): Promise<T> {
		const run = this.#queue.then(work);
		this.#queue = run.catch(() => {});
		return run;
	}

	/** 对话的索引那边的队列，同 queued()。 */
	#historyQueued<T>(work: () => Promise<T>): Promise<T> {
		const run = this.#historyQueue.then(work);
		this.#historyQueue = run.catch(() => {});
		return run;
	}
}
