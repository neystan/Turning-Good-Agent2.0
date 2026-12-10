// 记忆（阶段文档 B-5）：把笔记文件（notes.ts）和全文索引（search-index.ts）合成一个 Memory。
// 后端启动时建一个，交给 TGA 扩展的工具用。改笔记文件和笔记索引的操作排一个队，一个做完再做下一个，不同对话之间也是。
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { removeLeftoverTempsIn } from "../../shared/atomic-write.ts";
import {
	byScope,
	minuteText,
	type Note,
	NoteFiles,
	type NoteScope,
	normalizeContent,
	notesOf,
	replacingNote,
	scopeFromKey,
	scopeKey,
	withNote,
	withoutNote,
} from "./notes.ts";
import { MAX_QUERY_TERMS, type NoteHit, queryTerms, SearchIndex } from "./search-index.ts";

/** 记一条笔记后，最多列出这么多条相似的旧笔记。 */
const SIMILAR_LIMIT = 3;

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

/** 数据目录里放记忆的目录。 */
export function memoryDir(dataDir: string): string {
	return join(dataDir, "memory");
}

/**
 * 分数不到第一名一半的不要（阶段文档 B-5 的 6.2、6.4）：hits 已按分数从高到低排好。
 */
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

/**
 * 记忆：笔记文件、全文索引和写入的队列。用 Memory.open() 建。
 * 每个操作开始前先看一眼要用到的笔记文件有没有被手工改过（refresh），改过的重新读、重建它的索引。
 */
export class Memory {
	readonly #files: NoteFiles;
	readonly #index: SearchIndex;
	readonly #timeZone: string;
	#queue: Promise<unknown> = Promise.resolve();

	private constructor(files: NoteFiles, index: SearchIndex, timeZone: string) {
		this.#files = files;
		this.#index = index;
		this.#timeZone = timeZone;
	}

	/**
	 * 打开数据目录里的记忆：建 memory/（只有自己能进，0700），删掉上次没写完的临时文件，打开全文索引（不能用时删掉重建），
	 * 读一遍所有笔记文件，大小和修改时间和索引里记的不同的（包括后端停着时被手工改过的）重建索引。
	 * 来源里的时间按后端的系统时区写，启动时读一次，和时间标记一样。只在拿到单实例锁以后调用。
	 */
	static async open(dataDir: string, log: (line: string) => void): Promise<Memory> {
		const dir = memoryDir(dataDir);
		await mkdir(dir, { recursive: true, mode: 0o700 });
		for (const sub of [dir, join(dir, "conversations")]) await removeLeftoverTempsIn(sub, log);
		const index = SearchIndex.open(join(dir, "index.db"), log);
		const memory = new Memory(new NoteFiles(dir, log), index, Intl.DateTimeFormat().resolvedOptions().timeZone);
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
		this.#index.close();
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

	/** 删一条：从文件里删掉它的两行（手写的是一行），从全文索引里删掉。可以删任何范围的笔记。返回删掉的那条。 */
	deleteNote(id: string): Promise<Note> {
		return this.#queued(async () => {
			await this.#refresh("all");
			const note = this.#files.find(id);
			if (note === undefined) throw missing(id);
			const file = this.#files.file(note.scope);
			if (file === undefined) throw missing(id);
			const stamp = await this.#files.write(withoutNote(file, id));
			this.#index.deleteNote(scopeKey(note.scope), id, stamp);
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
	 * 否则只看给定的范围。每个范围都拿索引里记的大小和修改时间和文件现在的比，不一样就整个重建它的索引：
	 * 后端启动时大多一样，不用重建；上次写完文件、更新索引时出了错，这里也能补上。读不了的文件不动它的索引。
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
		await this.#files.refresh(scopes);
		for (const scope of scopes) {
			const state = this.#files.state(scope);
			const key = scopeKey(scope);
			if (state === undefined || this.#index.fileStamp(key) === state.stamp) continue;
			this.#index.replaceScope(key, state.notes, state.stamp);
		}
	}

	/** 排队执行：前一个操作做完（不管成败）再开始这一个。 */
	#queued<T>(work: () => Promise<T>): Promise<T> {
		const run = this.#queue.then(work);
		this.#queue = run.catch(() => {});
		return run;
	}
}
