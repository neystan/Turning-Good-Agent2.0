import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished } from "vitest";
import { indexTerms, MAX_QUERY_TERMS, queryTerms, SearchIndex } from "../src/server/memory/search-index.ts";
import { unit } from "./fixtures/fake-vectorizer.ts";

/** 新建一个临时目录，测试结束时删掉。 */
async function tempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "tga-index-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
	return dir;
}

/** 在临时目录里打开一个索引，测试结束时关掉；日志记进 logs。 */
async function openIndex(dir?: string): Promise<{ index: SearchIndex; path: string; logs: string[] }> {
	const path = join(dir ?? (await tempDir()), "index.db");
	const logs: string[] = [];
	const index = SearchIndex.open(path, (line) => logs.push(line));
	onTestFinished(() => index.close());
	return { index, path, logs };
}

describe("切词", () => {
	it("汉字拆成相邻的两字，去掉带虚字的两字；只有一个汉字的不收", () => {
		expect(indexTerms("车险快到期了")).toEqual(["车险", "险快", "快到", "到期"]);
		expect(indexTerms("我的车险")).toEqual(["车险"]);
		expect(indexTerms("猫")).toEqual([]);
		expect(indexTerms("每周三下午")).toEqual(["每周", "周三", "三下", "下午"]);
	});

	it("其他文字用 Intl.Segmenter 切，两个字以上、换成小写；数字也收；常见的虚词和代词去掉", () => {
		expect(indexTerms("用 DeepSeek-Flash 跑 TGA.md 的 Notes")).toEqual(["deepseek", "flash", "tga.md", "notes"]);
		expect(indexTerms("A 公司报价 4200")).toEqual(["公司", "司报", "报价", "4200"]);
		// "我看"是跨词拼出来的两字，照收（阶段文档 B-5 第 8 节的误附）。
		expect(indexTerms("这个是什么，帮我看一下 the plan and notes")).toEqual(["我看", "看一", "plan", "notes"]);
	});

	it("查询的词去重，按第一次出现的顺序，最多 100 个", () => {
		expect(queryTerms("车险车险 车险")).toEqual(["车险", "险车"]);
		const long = Array.from({ length: 300 }, (_, index) => `word${index}`).join(" ");
		const terms = queryTerms(long);
		expect(terms).toHaveLength(MAX_QUERY_TERMS);
		expect(terms[0]).toBe("word0");
	});
});

describe("全文索引", () => {
	it("按 BM25 查，越相关分数越高；按范围筛；英文的复数和时态还原成原形", async () => {
		const { index } = await openIndex();
		index.replaceScope(
			"global",
			[
				{ id: "n1", content: "用户的车险 2027-03-15 到期，打算换一家保险公司。" },
				{ id: "n2", content: "用户喜欢在 notes 里记 running 的数据" },
			],
			"1:1",
		);
		index.replaceScope("12", [{ id: "n3", content: "车险报价：A 公司 4200 元，B 公司 3900 元。" }], "2:2");

		const hits = index.searchNotes(queryTerms("车险快到期了，上次比价的结果是什么？"), undefined, 5);
		expect(hits.map((hit) => hit.id)).toEqual(["n1", "n3"]);
		expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
		expect(index.searchNotes(queryTerms("车险"), ["12"], 5).map((hit) => hit.id)).toEqual(["n3"]);
		expect(index.searchNotes(queryTerms("车险"), ["global", "12"], 5)).toHaveLength(2);
		expect(index.searchNotes(queryTerms("note run"), undefined, 5).map((hit) => hit.id)).toEqual(["n2"]);
		expect(index.searchNotes([], undefined, 5)).toEqual([]);
	});

	it("按字面查：每个关键词在原文里找，按命中几个排序，不分英文大小写；% 和 _ 当普通字符", async () => {
		const { index } = await openIndex();
		index.replaceScope(
			"global",
			[
				{ id: "n1", content: "用户的猫叫豆豆" },
				{ id: "n2", content: "猫和狗都打过疫苗，豆豆 100% 健康" },
				{ id: "n3", content: "C 语言的 file_name" },
			],
			"1:1",
		);
		expect(index.literalNotes(["猫", "豆豆", "100%"], undefined, 5).map((hit) => hit.id)).toEqual(["n2", "n1"]);
		expect(index.literalNotes(["c", "FILE_NAME"], undefined, 5).map((hit) => hit.id)).toEqual(["n3"]);
		expect(index.literalNotes(["file%name"], undefined, 5)).toEqual([]);
		expect(index.literalNotes(["猫"], ["12"], 5)).toEqual([]);
	});

	it("加、换、删一条，换掉整个范围；记下每个文件的大小和修改时间", async () => {
		const { index } = await openIndex();
		index.putNote("global", { id: "n1", content: "高铁票" }, "1:1");
		index.putNote("global", { id: "n2", content: "火锅店" }, "2:2");
		index.putNote("global", { id: "n1", content: "飞机票" }, "3:3");
		expect(index.notesOf("global")).toEqual([
			{ id: "n2", content: "火锅店" },
			{ id: "n1", content: "飞机票" },
		]);
		expect(index.fileStamp("global")).toBe("3:3");
		index.deleteNote("global", "n2", "4:4");
		expect(index.notesOf("global")).toEqual([{ id: "n1", content: "飞机票" }]);
		index.replaceScope("7", [{ id: "n9", content: "装修预算" }], "5:5");
		expect(index.stampedScopes()).toEqual(["7", "global"]);
		index.replaceScope("7", [], undefined);
		expect(index.stampedScopes()).toEqual(["global"]);
		expect(index.fileStamp("7")).toBeUndefined();
	});

	it("删掉的笔记，原文和切好的词都不留在索引文件里（按字节查）", async () => {
		const dir = await tempDir();
		const { index, path } = await openIndex(dir);
		// 英文的词在 FTS5 的索引里整个存着，查得出切好的词还在不在；原文另存，查得出原文。
		const word = "zebraquartz";
		const secret = `紫罗兰色的旧密码提示 ${word}`;
		index.replaceScope(
			"global",
			Array.from({ length: 200 }, (_, n) => ({ id: `n${n}`, content: `第 ${n} 条普通的笔记，记一点日常的事情` })),
			"1:1",
		);
		index.putNote("global", { id: "secret", content: secret }, "2:2");
		expect((await readFile(path)).includes(Buffer.from(secret))).toBe(true);
		index.deleteNote("global", "secret", "3:3");
		const after = await readFile(path);
		expect(after.includes(Buffer.from(secret))).toBe(false);
		expect(after.includes(Buffer.from(word))).toBe(false);
		expect(index.searchNotes(queryTerms("紫罗兰"), undefined, 5)).toEqual([]);
	});

	it("不是数据库、版本号不对、切法的版本或 ICU 的版本不对时，删掉重建并记一行日志；能用时照用", async () => {
		const dir = await tempDir();
		const path = join(dir, "index.db");
		const first = SearchIndex.open(path, () => {});
		first.putNote("global", { id: "n1", content: "高铁票" }, "1:1");
		first.close();

		// 能用：原来的内容还在，不记日志。
		const logs: string[] = [];
		const again = SearchIndex.open(path, (line) => logs.push(line));
		expect(again.notesOf("global")).toEqual([{ id: "n1", content: "高铁票" }]);
		again.close();
		expect(logs).toEqual([]);

		for (const [change, reason] of [
			["UPDATE meta SET value = '0' WHERE key = 'tokenizer'", "切法的版本不对（0）"],
			["UPDATE meta SET value = '1.0' WHERE key = 'icu'", `ICU 的版本变了（1.0 → ${process.versions.icu}）`],
			["PRAGMA user_version = 99", "版本号不对（99）"],
		] as const) {
			const reopened = SearchIndex.open(path, () => {});
			reopened.putNote("global", { id: "n1", content: "高铁票" }, "1:1");
			reopened.close();
			const db = new DatabaseSync(path);
			db.exec(change);
			db.close();
			const rebuiltLogs: string[] = [];
			const rebuilt = SearchIndex.open(path, (line) => rebuiltLogs.push(line));
			expect(rebuiltLogs).toEqual([`全文索引 ${path} ${reason}，删掉重建`]);
			expect(rebuilt.notesOf("global")).toEqual([]);
			expect(rebuilt.fileStamp("global")).toBeUndefined();
			rebuilt.close();
		}

		await writeFile(path, "这不是数据库".repeat(200));
		const brokenLogs: string[] = [];
		const rebuilt = SearchIndex.open(path, (line) => brokenLogs.push(line));
		expect(brokenLogs).toHaveLength(1);
		expect(brokenLogs[0]).toMatch(/^全文索引 .+ 读不了（file is not a database），删掉重建$/);
		rebuilt.putNote("global", { id: "n2", content: "火锅店" }, "1:1");
		expect(rebuilt.searchNotes(queryTerms("火锅"), undefined, 5).map((hit) => hit.id)).toEqual(["n2"]);
		rebuilt.close();
	});
});

describe("对话的索引", () => {
	/** 一条对话消息，时间按条目编号造。 */
	const message = (entryId: number, conversationId: number, content: string, role: "user" | "assistant" = "user") => ({
		entryId,
		conversationId,
		role,
		time: 1_000 * entryId,
		content,
	});
	const ids = (found: readonly { entryId: number }[]) => found.map((item) => item.entryId);

	it("收消息，记下补到了哪个条目和标题；同一个条目只收一次；标题有了就不再换", async () => {
		const { index } = await openIndex();
		expect(index.historyProgress(3)).toBe(0);
		expect(index.historyTitle(3)).toBe("");
		index.addMessages([message(10, 3, "车险快到期了"), message(11, 3, "要不要比价", "assistant")], {
			conversationId: 3,
			lastEntryId: 12,
			title: "车险快到期了",
		});
		index.addMessages([message(11, 3, "重复的条目，不收")], {
			conversationId: 3,
			lastEntryId: 20,
			title: "别的标题",
		});
		expect(index.historyProgress(3)).toBe(20);
		expect(index.historyTitle(3)).toBe("车险快到期了");
		expect(index.searchMessages(queryTerms("比价"), {}, 5)).toEqual([message(11, 3, "要不要比价", "assistant")]);
		expect(index.searchMessages(queryTerms("重复"), {}, 5)).toEqual([]);

		// 还没有标题的对话（比如第一批里没有用户消息），以后补上。
		index.addMessages([], { conversationId: 4, lastEntryId: 30, title: "" });
		index.addMessages([message(31, 4, "第一句")], { conversationId: 4, lastEntryId: 31, title: "第一句" });
		expect(index.historyTitle(4)).toBe("第一句");
	});

	it("按 BM25 查、按字面查；只搜一个对话；去掉一个对话里从某个条目起的消息；最多 limit 条", async () => {
		const { index } = await openIndex();
		index.addMessages([message(1, 1, "家里的猫叫豆豆"), message(2, 1, "豆豆三岁了", "assistant")], {
			conversationId: 1,
			lastEntryId: 2,
			title: "家里的猫叫豆豆",
		});
		index.addMessages([message(3, 2, "豆豆的猫粮快吃完了"), message(4, 2, "豆豆今天打疫苗")], {
			conversationId: 2,
			lastEntryId: 4,
			title: "豆豆的猫粮快吃完了",
		});
		expect(ids(index.searchMessages(queryTerms("豆豆"), {}, 10)).sort()).toEqual([1, 2, 3, 4]);
		expect(ids(index.searchMessages(queryTerms("豆豆"), { conversationId: 2 }, 10)).sort()).toEqual([3, 4]);
		const cutoff = { conversationId: 2, fromEntryId: 4 };
		expect(ids(index.searchMessages(queryTerms("豆豆"), { cutoff }, 10)).sort()).toEqual([1, 2, 3]);
		expect(index.searchMessages(queryTerms("豆豆"), {}, 2)).toHaveLength(2);
		expect(index.searchMessages([], {}, 10)).toEqual([]);

		// 按字面：单个的字也找得到；按命中几个排序，一样多的新的在前；% 当普通字符。
		expect(ids(index.literalMessages(["猫", "粮"], {}, 10))).toEqual([3, 1]);
		expect(ids(index.literalMessages(["豆豆"], {}, 10))).toEqual([4, 3, 2, 1]);
		expect(ids(index.literalMessages(["猫"], { cutoff: { conversationId: 2, fromEntryId: 3 } }, 10))).toEqual([1]);
		expect(ids(index.literalMessages(["猫"], { conversationId: 1 }, 10))).toEqual([1]);
		expect(index.literalMessages(["100%"], {}, 10)).toEqual([]);
		expect(index.literalMessages([], {}, 10)).toEqual([]);
	});
});

describe("笔记的向量", () => {
	it("存、读、按编号覆盖、删；删笔记时连同它的向量一起删；模型的名字变了就清空", async () => {
		const { index, path } = await openIndex();
		expect(index.vectorModel()).toBeUndefined();
		expect(index.noteVectors()).toEqual([]);

		index.resetVectors("fake-1");
		expect(index.vectorModel()).toBe("fake-1");
		index.putNote("global", { id: "n1", content: "车险 2027-03-15 到期。" }, "1:1");
		index.putNote("global", { id: "n2", content: "车的年检 2027-06 到期。" }, "2:2");
		index.putVector("n1", "旧的哈希", unit(1, 0));
		index.putVector("n1", "哈希一", unit(0.6, 0.8));
		index.putVector("n2", "哈希二", unit(0, 1));
		const stored = index.noteVectors().sort((a, b) => a.id.localeCompare(b.id));
		expect(stored.map(({ id, hash }) => [id, hash])).toEqual([
			["n1", "哈希一"],
			["n2", "哈希二"],
		]);
		expect(Array.from(stored[0]?.vector.slice(0, 2) ?? [])).toEqual([Math.fround(0.6), Math.fround(0.8)]);
		expect(stored[0]?.vector).toHaveLength(384);

		index.deleteNote("global", "n1", "3:3");
		expect(index.noteVectors().map((row) => row.id)).toEqual(["n2"]);
		index.deleteVectors(["n2", "没有这条"]);
		expect(index.noteVectors()).toEqual([]);

		index.putVector("n2", "哈希二", unit(0, 1));
		index.resetVectors("fake-2");
		expect(index.vectorModel()).toBe("fake-2");
		expect(index.noteVectors()).toEqual([]);

		// 关掉再打开，存着的向量和模型的名字都在。
		index.putVector("n2", "哈希二", unit(0, 1));
		index.close();
		const reopened = SearchIndex.open(path, () => {});
		expect(reopened.vectorModel()).toBe("fake-2");
		expect(reopened.noteVectors().map((row) => row.id)).toEqual(["n2"]);
		reopened.close();
	});
});
