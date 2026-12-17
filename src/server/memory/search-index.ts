// 全文索引 memory/index.db（阶段文档 B-5 的 6.3）：用 Node 自带的 node:sqlite 打开，只有后端用。
// 里面是笔记和对话消息两张全文表，还有笔记的向量（B-5b 的 6.4）。它是派生的：内容都能从笔记文件和 tga.db 重建，
// 向量能重算；删掉、打不开、版本不对时，启动时删掉重建，也不进备份。
// 切词在这里（indexTerms()）：汉字按相邻两字，其他文字用 Intl.Segmenter；写入和查询用同一个函数。
import { existsSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { charCount } from "../../shared/text.ts";

/** 切法的版本号：改了切词的规则（indexTerms()）就加一，旧的索引在启动时删掉重建。 */
export const TOKENIZER_VERSION = 1;

/**
 * 表结构的版本号，存在 SQLite 的 user_version 里；改了表结构、或者改了收哪些内容就加一，旧的索引在启动时删掉重建。
 * 3：加了笔记的向量（B-5b）。4：对话的消息不收 Router（#1），派来的消息只收原话（C-2 的 6.1、6.2），表结构没变。
 */
const SCHEMA_VERSION = 4;

/** 查询最多用这么多个词：很长的消息只看前面的部分。 */
export const MAX_QUERY_TERMS = 100;

/** 带这些字的两字不收：多半是虚字拼出来的，几乎每句话都有（"期了""是什"）。 */
const FUNCTION_CHARS = /[的了吗呢吧啊么呀是]/u;

/** 常见的虚词和代词：几乎每句话都有，收进来只会带来误附。汉字的是两字，英文的是小写的词。 */
const STOP_WORDS: ReadonlySet<string> = new Set([
	"什么",
	"怎么",
	"怎样",
	"为什",
	"这个",
	"那个",
	"这些",
	"那些",
	"一下",
	"一些",
	"一个",
	"可以",
	"我们",
	"你们",
	"他们",
	"她们",
	"它们",
	"自己",
	"没有",
	"就是",
	"还是",
	"但是",
	"因为",
	"所以",
	"如果",
	"然后",
	"已经",
	"这样",
	"那样",
	"知道",
	"觉得",
	"帮我",
	"the",
	"and",
	"for",
	"are",
	"was",
	"were",
	"you",
	"your",
	"with",
	"this",
	"that",
	"these",
	"those",
	"what",
	"how",
	"can",
	"not",
	"but",
	"from",
	"have",
	"has",
	"had",
	"will",
	"would",
	"should",
	"could",
	"about",
	"into",
	"than",
	"then",
	"them",
	"they",
	"their",
	"there",
	"here",
	"when",
	"where",
	"which",
	"who",
	"why",
	"also",
	"just",
	"very",
	"its",
	"is",
	"it",
	"to",
	"of",
	"in",
	"on",
	"at",
	"an",
	"or",
	"be",
	"do",
	"me",
	"my",
	"we",
	"he",
	"she",
	"so",
	"if",
	"as",
	"by",
]);

/** 一段连着的汉字。 */
const HAN_RUN = /(\p{Script=Han}+)/u;
const HAN = /^\p{Script=Han}/u;

/** 汉字以外的文字（英文、数字）的切词器：按 ICU 的规则切，只用它的"像词"的部分。 */
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });

/**
 * 切词（阶段文档 B-5 的 6.3），写入索引和查询都用它：
 * - 连着的一段汉字拆成相邻的两个字，去掉带虚字（FUNCTION_CHARS）的两字；只有一个汉字的不收；
 * - 其他文字用 Intl.Segmenter 切，只留"像词"的、两个字以上（按码点数）的，换成小写；
 * - 再去掉常见的虚词和代词（STOP_WORDS）。
 * 按原文的顺序返回，可能有重复。英文的词形还原（notes 和 note）交给 FTS5 的 porter。
 */
export function indexTerms(text: string): string[] {
	const terms: string[] = [];
	for (const part of text.split(HAN_RUN)) {
		if (part === "") continue;
		if (HAN.test(part)) {
			const chars = [...part];
			for (let i = 0; i + 1 < chars.length; i++) {
				const pair = `${chars[i]}${chars[i + 1]}`;
				if (!FUNCTION_CHARS.test(pair)) terms.push(pair);
			}
			continue;
		}
		for (const { segment, isWordLike } of segmenter.segment(part)) {
			if (isWordLike && charCount(segment) >= 2) terms.push(segment.toLowerCase());
		}
	}
	return terms.filter((term) => !STOP_WORDS.has(term));
}

/** 查询用的词：indexTerms() 去重，最多 MAX_QUERY_TERMS 个，按第一次出现的顺序。 */
export function queryTerms(text: string): string[] {
	return [...new Set(indexTerms(text))].slice(0, MAX_QUERY_TERMS);
}

/** 把查询的词写成 FTS5 的查询：每个词加上双引号（里面的双引号写两遍），用 OR 连起来。 */
function matchExpression(terms: readonly string[]): string {
	return terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(" OR ");
}

/** LIKE 的模式：关键词前后加 %，关键词里的 %、_ 和转义符本身前面加转义符 \。 */
function likePattern(keyword: string): string {
	return `%${keyword.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

/** 一条命中：笔记的编号和分数（越大越相关）。 */
export type NoteHit = { readonly id: string; readonly score: number };

/** 索引里的一条笔记：编号和原文。 */
export type IndexedNote = { readonly id: string; readonly content: string };

/** 存着的一条笔记的向量：编号、算的时候笔记内容的哈希、向量。 */
export type StoredVector = { readonly id: string; readonly hash: string; readonly vector: Float32Array };

/** 索引里的一条对话消息：条目编号、所在的对话、谁说的、时间（毫秒）和原文。 */
export type IndexedMessage = {
	readonly entryId: number;
	readonly conversationId: number;
	readonly role: "user" | "assistant";
	readonly time: number;
	readonly content: string;
};

/** 搜对话时要去掉的：这个对话里从这个条目起（含）的消息，就是正在回答的问题本身和它以后的。 */
export type HistoryCutoff = { readonly conversationId: number; readonly fromEntryId: number };

/** 搜对话的范围：只搜一个对话（undefined 表示所有对话），去掉的部分。 */
export type HistoryFilter = { readonly conversationId?: number; readonly cutoff?: HistoryCutoff };

/** 按 HistoryFilter 拼出的 SQL 条件（以 AND 开头，可以为空）和它的参数。 */
function historyCondition(filter: HistoryFilter): { sql: string; params: number[] } {
	const parts: string[] = [];
	const params: number[] = [];
	if (filter.conversationId !== undefined) {
		parts.push("AND conversation = ?");
		params.push(filter.conversationId);
	}
	if (filter.cutoff !== undefined) {
		parts.push("AND NOT (conversation = ? AND rowid >= ?)");
		params.push(filter.cutoff.conversationId, filter.cutoff.fromEntryId);
	}
	return { sql: parts.join(" "), params };
}

/**
 * 全文索引。node:sqlite 是同步的：每个操作都在当前线程里做完，笔记只有几千条时都在毫秒级。
 * 不排队、不检查谁在调用：写入的先后由 memory.ts 的队列保证。
 */
export class SearchIndex {
	readonly #db: DatabaseSync;

	private constructor(db: DatabaseSync) {
		this.#db = db;
	}

	/**
	 * 打开 path 上的索引。文件不存在时新建；打不开、不是数据库、版本号（user_version）不对、切法的版本或 ICU 的版本
	 * 和现在的不同时，删掉它（连同辅助文件）重建，并记一行日志。重建以后是空的，由调用方从笔记文件补进来。
	 * 用默认的回滚日志（不用 WAL）：WAL 文件里会留着删掉的笔记的旧页面，删掉的内容不该留在文件里（6.3）。
	 */
	static open(path: string, log: (line: string) => void): SearchIndex {
		// 临时集合只在内存建表，不能碰工作目录里碰巧同名的文件。
		const reason = path === ":memory:" ? "new" : staleReason(path);
		if (path !== ":memory:" && reason !== undefined) {
			if (reason !== "new") log(`全文索引 ${path} ${reason}，删掉重建`);
			removeIndexFiles(path);
		}
		const db = new DatabaseSync(path);
		try {
			// secure_delete 不存在文件里，每次打开都要设：删掉的内容在文件里用零覆盖。
			db.exec("PRAGMA secure_delete = ON");
			if (reason !== undefined) createSchema(db);
		} catch (error) {
			db.close();
			throw error;
		}
		return new SearchIndex(db);
	}

	/** 关掉数据库。可以重复调用。 */
	close(): void {
		if (this.#db.isOpen) this.#db.close();
	}

	/** 一个范围的笔记文件索引时的大小和修改时间（"大小:修改时间"）；还没索引过时为 undefined。 */
	fileStamp(scope: string): string | undefined {
		const row = this.#db.prepare("SELECT stamp FROM note_files WHERE scope = ?").get(scope) as
			| { stamp: string }
			| undefined;
		return row?.stamp;
	}

	/** 索引过笔记文件的所有范围。 */
	stampedScopes(): string[] {
		const rows = this.#db.prepare("SELECT scope FROM note_files ORDER BY scope").all() as { scope: string }[];
		return rows.map((row) => row.scope);
	}

	/** 索引里一个范围的所有笔记，按写入的先后。 */
	notesOf(scope: string): IndexedNote[] {
		return this.#db
			.prepare("SELECT id, content FROM notes WHERE scope = ? ORDER BY rowid")
			.all(scope) as IndexedNote[];
	}

	/**
	 * 把一个范围的笔记整个换成 notes，并记下这个文件现在的大小和修改时间（stamp 为 undefined 表示文件没了，
	 * 删掉记录）。在一个事务里做完。
	 */
	replaceScope(scope: string, notes: readonly IndexedNote[], stamp: string | undefined): void {
		this.#transaction(() => {
			this.#db.prepare("DELETE FROM notes WHERE scope = ?").run(scope);
			const insert = this.#db.prepare("INSERT INTO notes (words, id, scope, content) VALUES (?, ?, ?, ?)");
			for (const note of notes) insert.run(indexTerms(note.content).join(" "), note.id, scope, note.content);
			this.#setStamp(scope, stamp);
		});
	}

	/** 加上或换掉一条笔记（按编号），同时记下文件现在的大小和修改时间。在一个事务里做完。 */
	putNote(scope: string, note: IndexedNote, stamp: string): void {
		this.#transaction(() => {
			this.#db.prepare("DELETE FROM notes WHERE id = ?").run(note.id);
			this.#db
				.prepare("INSERT INTO notes (words, id, scope, content) VALUES (?, ?, ?, ?)")
				.run(indexTerms(note.content).join(" "), note.id, scope, note.content);
			this.#setStamp(scope, stamp);
		});
	}

	/** 删掉一条笔记（按编号）和它的向量，同时记下文件现在的大小和修改时间。在一个事务里做完。 */
	deleteNote(scope: string, id: string, stamp: string): void {
		this.#transaction(() => {
			this.#db.prepare("DELETE FROM notes WHERE id = ?").run(id);
			this.#db.prepare("DELETE FROM note_vectors WHERE id = ?").run(id);
			this.#setStamp(scope, stamp);
		});
	}

	/** 存着的笔记的向量是用哪个模型算的（Vectorizer.model）；还没记过时为 undefined。 */
	vectorModel(): string | undefined {
		const row = this.#db.prepare("SELECT value FROM meta WHERE key = 'vector_model'").get() as
			| { value: string }
			| undefined;
		return row?.value;
	}

	/** 换了模型：清空笔记的向量，记下新的模型名。在一个事务里做完。 */
	resetVectors(model: string): void {
		this.#transaction(() => {
			this.#db.exec("DELETE FROM note_vectors");
			this.#db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('vector_model', ?)").run(model);
		});
	}

	/** 存着的所有笔记的向量。向量按 32 位浮点存，读出来是复制的一份；字节数不是 4 的倍数的（坏了）跳过。 */
	noteVectors(): StoredVector[] {
		const rows = this.#db.prepare("SELECT id, hash, vector FROM note_vectors").all() as {
			id: string;
			hash: string;
			vector: Uint8Array;
		}[];
		return rows.flatMap(({ id, hash, vector: bytes }) =>
			bytes.byteLength % 4 === 0
				? [
						{
							id,
							hash,
							vector: new Float32Array(
								bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
							),
						},
					]
				: [],
		);
	}

	/** 存一条笔记的向量（按编号覆盖）；hash 是算的时候笔记内容的哈希。 */
	putVector(id: string, hash: string, vector: Float32Array): void {
		this.#db
			.prepare("INSERT OR REPLACE INTO note_vectors (id, hash, vector) VALUES (?, ?, ?)")
			.run(id, hash, new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength));
	}

	/** 删掉这些笔记的向量（没有的不管）。在一个事务里做完。 */
	deleteVectors(ids: Iterable<string>): void {
		this.#transaction(() => {
			const remove = this.#db.prepare("DELETE FROM note_vectors WHERE id = ?");
			for (const id of ids) remove.run(id);
		});
	}

	/**
	 * 按 BM25 查笔记：terms 是 queryTerms() 切好的词，scopes 是要查的范围（undefined 表示全部），最多 limit 条，
	 * 分数从高到低。没有词时什么也不查。
	 */
	searchNotes(terms: readonly string[], scopes: readonly string[] | undefined, limit: number): NoteHit[] {
		if (terms.length === 0) return [];
		const filter = scopes === undefined ? "" : "AND scope IN (SELECT value FROM json_each(?))";
		const rows = this.#db
			.prepare(`SELECT id, bm25(notes) AS rank FROM notes WHERE notes MATCH ? ${filter} ORDER BY rank LIMIT ?`)
			.all(
				...(scopes === undefined
					? [matchExpression(terms), limit]
					: [matchExpression(terms), JSON.stringify(scopes), limit]),
			) as { id: string; rank: number }[];
		// FTS5 的 bm25() 越小越相关（是负数），换成越大越相关。
		return rows.map((row) => ({ id: row.id, score: -row.rank }));
	}

	/**
	 * 按字面查笔记：每个关键词在原文里找（不分英文大小写），按命中了几个排序，一样多的新的在前；一个也没命中的不要。
	 * 用于 BM25 一条也查不到的时候（单个的字、切不出来的词）。scopes、limit 同 searchNotes()。
	 */
	literalNotes(keywords: readonly string[], scopes: readonly string[] | undefined, limit: number): NoteHit[] {
		if (keywords.length === 0) return [];
		const hits = keywords.map(() => "(content LIKE ? ESCAPE '\\')").join(" + ");
		const filter = scopes === undefined ? "" : "WHERE scope IN (SELECT value FROM json_each(?))";
		const rows = this.#db
			.prepare(
				`SELECT id, hits FROM (SELECT rowid, id, ${hits} AS hits FROM notes ${filter}) WHERE hits > 0 ORDER BY hits DESC, rowid DESC LIMIT ?`,
			)
			.all(...keywords.map(likePattern), ...(scopes === undefined ? [] : [JSON.stringify(scopes)]), limit) as {
			id: string;
			hits: number;
		}[];
		return rows.map((row) => ({ id: row.id, score: row.hits }));
	}

	/** 一个对话补到了哪个条目（含）；还没补过时为 0。 */
	historyProgress(conversationId: number): number {
		const row = this.#db.prepare("SELECT last_entry FROM history WHERE conversation = ?").get(conversationId) as
			| { last_entry: number }
			| undefined;
		return row?.last_entry ?? 0;
	}

	/** 对话的标题（第一条用户消息的开头，和 /list 一样）；还没收到用户消息时为空字符串。 */
	historyTitle(conversationId: number): string {
		const row = this.#db.prepare("SELECT title FROM history WHERE conversation = ?").get(conversationId) as
			| { title: string }
			| undefined;
		return row?.title ?? "";
	}

	/**
	 * 收一批对话消息，记下 conversationId 这个对话补到了 lastEntryId（含）；title 不为空、这个对话还没有标题时记下标题。
	 * 在一个事务里做完。同一个条目只收一次（按条目编号）。
	 */
	addMessages(
		messages: readonly IndexedMessage[],
		progress: { readonly conversationId: number; readonly lastEntryId: number; readonly title: string },
	): void {
		this.#transaction(() => {
			const exists = this.#db.prepare("SELECT 1 FROM messages WHERE rowid = ?");
			const insert = this.#db.prepare(
				"INSERT INTO messages (rowid, words, conversation, role, time, content) VALUES (?, ?, ?, ?, ?, ?)",
			);
			for (const message of messages) {
				if (exists.get(message.entryId) !== undefined) continue;
				insert.run(
					message.entryId,
					indexTerms(message.content).join(" "),
					message.conversationId,
					message.role,
					message.time,
					message.content,
				);
			}
			this.#db
				.prepare(
					`INSERT INTO history (conversation, last_entry, title) VALUES (?, ?, ?)
					ON CONFLICT (conversation) DO UPDATE SET last_entry = excluded.last_entry,
					title = CASE WHEN history.title = '' THEN excluded.title ELSE history.title END`,
				)
				.run(progress.conversationId, progress.lastEntryId, progress.title);
		});
	}

	/** 按 BM25 搜对话消息：terms 是 queryTerms() 切好的词，范围见 HistoryFilter，最多 limit 条，分数从高到低。 */
	searchMessages(terms: readonly string[], filter: HistoryFilter, limit: number): IndexedMessage[] {
		if (terms.length === 0) return [];
		const condition = historyCondition(filter);
		const rows = this.#db
			.prepare(
				`SELECT rowid AS entryId, conversation AS conversationId, role, time, content, bm25(messages) AS rank
				FROM messages WHERE messages MATCH ? ${condition.sql} ORDER BY rank LIMIT ?`,
			)
			.all(matchExpression(terms), ...condition.params, limit) as (IndexedMessage & { rank: number })[];
		return rows.map(({ rank: _rank, ...message }) => message);
	}

	/**
	 * 按字面搜对话消息：每个关键词在原文里找（不分英文大小写），按命中了几个排序，一样多的新的在前；一个也没命中的不要。
	 * 用于 BM25 一条也查不到的时候。范围和 limit 同 searchMessages()。要把所有消息扫一遍，比 BM25 慢。
	 */
	literalMessages(keywords: readonly string[], filter: HistoryFilter, limit: number): IndexedMessage[] {
		if (keywords.length === 0) return [];
		const hits = keywords.map(() => "(content LIKE ? ESCAPE '\\')").join(" + ");
		const condition = historyCondition(filter);
		const rows = this.#db
			.prepare(
				`SELECT entryId, conversationId, role, time, content FROM (
					SELECT rowid AS entryId, conversation AS conversationId, role, time, content, ${hits} AS hits
					FROM messages WHERE 1 ${condition.sql}
				) WHERE hits > 0 ORDER BY hits DESC, entryId DESC LIMIT ?`,
			)
			.all(...keywords.map(likePattern), ...condition.params, limit) as IndexedMessage[];
		return rows;
	}

	/** 记下（或删掉）一个范围的文件的大小和修改时间。 */
	#setStamp(scope: string, stamp: string | undefined): void {
		if (stamp === undefined) this.#db.prepare("DELETE FROM note_files WHERE scope = ?").run(scope);
		else this.#db.prepare("INSERT OR REPLACE INTO note_files (scope, stamp) VALUES (?, ?)").run(scope, stamp);
	}

	/** 在一个事务里执行 work；出错时回滚，再把错误抛出去。 */
	#transaction(work: () => void): void {
		this.#db.exec("BEGIN");
		try {
			work();
			this.#db.exec("COMMIT");
		} catch (error) {
			this.#db.exec("ROLLBACK");
			throw error;
		}
	}
}

/**
 * path 上的索引要不要删掉重建，为什么：文件不存在、或者是个空的数据库时是 "new"；打不开、不是数据库、版本号或切法、
 * ICU 的版本不对时是原因的说明；能直接用时为 undefined。只读不写：检查完就关掉。
 */
function staleReason(path: string): string | undefined {
	if (!existsSync(path)) return "new";
	let db: DatabaseSync;
	try {
		db = new DatabaseSync(path);
	} catch (error) {
		return `打不开（${describe(error)}）`;
	}
	try {
		const { user_version: version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
		if (version === 0) {
			const tables = db.prepare("SELECT count(*) AS n FROM sqlite_schema").get() as { n: number };
			return tables.n === 0 ? "new" : "版本号不对（0）";
		}
		if (version !== SCHEMA_VERSION) return `版本号不对（${version}）`;
		const meta = new Map(
			(db.prepare("SELECT key, value FROM meta").all() as { key: string; value: string }[]).map((row) => [
				row.key,
				row.value,
			]),
		);
		if (meta.get("tokenizer") !== String(TOKENIZER_VERSION)) return `切法的版本不对（${meta.get("tokenizer")}）`;
		if (meta.get("icu") !== icuVersion()) return `ICU 的版本变了（${meta.get("icu")} → ${icuVersion()}）`;
		return undefined;
	} catch (error) {
		return `读不了（${describe(error)}）`;
	} finally {
		db.close();
	}
}

/** 错误的简短说明：SQLite 给的错误信息（比如 file is not a database）。 */
function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Node 用的 ICU 的版本：英文切词按它的规则，版本变了切法可能跟着变。 */
function icuVersion(): string {
	return process.versions.icu ?? "none";
}

/** 删掉索引文件和它的辅助文件（回滚日志等）；不存在的不管。 */
function removeIndexFiles(path: string): void {
	for (const suffix of ["", "-journal", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
}

/**
 * 建表：meta 记切法和 ICU 的版本；notes 是笔记的全文表（切好的词、编号、范围、原文，只有词参与检索），
 * 打开 FTS5 的 secure-delete，删掉的笔记不留在索引里；note_files 记每个笔记文件索引时的大小和修改时间；
 * messages 是对话消息的全文表（rowid 是条目编号；切好的词、对话、谁说的、时间、原文，只有词参与检索），
 * history 记每个对话补到了哪个条目和它的标题；note_vectors 是笔记的向量（编号、算的时候内容的哈希、32 位浮点的向量），
 * 用哪个模型算的记在 meta 的 vector_model 里（第一次存向量前才写）。最后写 user_version，表示建好了。
 */
function createSchema(db: DatabaseSync): void {
	db.exec(`
		CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
		CREATE VIRTUAL TABLE notes USING fts5(words, id UNINDEXED, scope UNINDEXED, content UNINDEXED, tokenize = 'porter unicode61');
		INSERT INTO notes (notes, rank) VALUES ('secure-delete', 1);
		CREATE TABLE note_files (scope TEXT PRIMARY KEY, stamp TEXT NOT NULL) STRICT;
		CREATE TABLE note_vectors (id TEXT PRIMARY KEY, hash TEXT NOT NULL, vector BLOB NOT NULL) STRICT;
		CREATE VIRTUAL TABLE messages USING fts5(words, conversation UNINDEXED, role UNINDEXED, time UNINDEXED, content UNINDEXED, tokenize = 'porter unicode61');
		INSERT INTO messages (messages, rank) VALUES ('secure-delete', 1);
		CREATE TABLE history (conversation INTEGER PRIMARY KEY, last_entry INTEGER NOT NULL, title TEXT NOT NULL) STRICT;
	`);
	const insert = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)");
	insert.run("tokenizer", String(TOKENIZER_VERSION));
	insert.run("icu", icuVersion());
	db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
}
