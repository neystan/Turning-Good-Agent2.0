// 笔记的向量（规格 3.14）：用假的向量器启动后端，看自动附上、搜笔记、记一条后列出相似的怎么用打分，
// 向量怎么跟着笔记走，向量器出错和关闭时怎么办。假的向量器给出的余弦相似度是测试定的（fixtures/fake-vectorizer.ts）。
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type AssistantMessage, fauxAssistantMessage, type Message } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { ATTACH_HEADER } from "../src/server/memory/recall.ts";
import { fakeVectorizer } from "./fixtures/fake-vectorizer.ts";
import { ask, calls, newConversation, results, start, tempDataDir } from "./fixtures/memory-server.ts";

/** 用户消息开头的时间标记。 */
const STAMP = /^\[\d{4}-\d{2}-\d{2} 周. \d{2}:\d{2} [+-]\d{2}:\d{2}\]\s/;

/** 一次请求里各条用户消息的文字，去掉开头的时间标记。 */
function userTexts(messages: readonly Message[]): string[] {
	return messages.flatMap((message) =>
		message.role === "user" && typeof message.content === "string" ? [message.content.replace(STAMP, "")] : [],
	);
}

/** 一条用户消息后面附上的笔记的内容（去掉括号里的说明）；没有附上时为空数组。 */
function attachedContents(text: string): string[] {
	const at = text.indexOf(ATTACH_HEADER);
	if (at === -1) return [];
	return text
		.slice(at + ATTACH_HEADER.length)
		.split("\n")
		.slice(1)
		.map((line) => line.replace(/^- /, "").replace(/（[^（]+）$/, ""));
}

/** 假模型的回答函数：先记下这次请求的消息，再给出 answer。 */
function recorded(requests: (readonly Message[])[], answer: AssistantMessage) {
	return (context: { messages: readonly Message[] }) => {
		requests.push(context.messages);
		return answer;
	};
}

/** 在还没启动后端的数据目录里写笔记文件（每条是手写的一行）。name 是 memory/ 下的文件名。 */
/**
 * 在 dataDir 上先启动一次后端、拿到《日常》的编号再关掉：测试在《日常》里提问，它的笔记文件要在启动前写好，
 * 启动时才会补算向量。重新启动以后《日常》还是这一个。
 */
async function dailyIdOf(dataDir: string): Promise<number> {
	const { server } = await start(dataDir);
	const id = server.daily.id;
	await server.close();
	return id;
}

async function writeNotes(dataDir: string, name: string, title: string, notes: readonly string[]): Promise<void> {
	const path = join(dataDir, "memory", name);
	await mkdir(join(path, ".."), { recursive: true });
	await writeFile(path, `# ${title}\n\n${notes.map((note) => `- ${note}\n`).join("")}`);
}

/** 索引里存着的笔记的向量：编号 → 算的时候内容的哈希。另开一个只读的连接去读。 */
function storedVectors(dataDir: string): Map<string, string> {
	const db = new DatabaseSync(join(dataDir, "memory", "index.db"), { readOnly: true });
	try {
		const rows = db.prepare("SELECT id, hash FROM note_vectors").all() as { id: string; hash: string }[];
		return new Map(rows.map((row) => [row.id, row.hash]));
	} finally {
		db.close();
	}
}

/** 索引里存着的一条笔记的向量；没有时为 undefined。另开一个只读的连接去读。 */
function storedVector(dataDir: string, id: string): Float32Array | undefined {
	const db = new DatabaseSync(join(dataDir, "memory", "index.db"), { readOnly: true });
	try {
		const row = db.prepare("SELECT vector FROM note_vectors WHERE id = ?").get(id) as
			| { vector: Uint8Array }
			| undefined;
		if (row === undefined) return undefined;
		const bytes = row.vector;
		return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
	} finally {
		db.close();
	}
}

/** 笔记内容的哈希，和 memory.ts 存的一样。 */
function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

/** 车险的几条笔记和问法：向量是测试定的，余弦相似度见各条的说明。 */
const CAR = {
	insurance: "车险 2027-03-15 到期",
	inspection: "车的年检 2027-06 到期",
	paraphrase: "我的车的保单什么时候失效？",
	unrelated: "老板提到期权激励的事了吗？",
};

describe("自动附上（向量）", () => {
	it("换了说法、一个词都对不上的，靠向量附上；碰巧有两个字一样、意思不像的不附", async () => {
		const dataDir = await tempDataDir();
		await writeNotes(dataDir, "global.md", "全局笔记", [CAR.insurance, CAR.inspection]);
		const fake = fakeVectorizer({
			[`passage: ${CAR.insurance}`]: [1, 0],
			[`passage: ${CAR.inspection}`]: [0, 1],
			// 和车险那条一样（余弦 1，向量分 1），和年检那条不像（余弦 0）
			[`query: ${CAR.paraphrase}`]: [1, 0],
		});
		const { server, faux, logs } = await start(dataDir, {}, async () => fake);
		await server.memory.vectorsIdle();
		expect(logs.some((line) => /^向量模型准备好了，用了 [\d.]+ 秒；2 条笔记的向量在后台补算$/.test(line))).toBe(true);
		expect(logs.some((line) => /^笔记的向量补好了：2 条，用了 [\d.]+ 秒$/.test(line))).toBe(true);
		const requests: (readonly Message[])[] = [];
		faux.setResponses([
			recorded(requests, fauxAssistantMessage("好的")),
			recorded(requests, fauxAssistantMessage("好的")),
		]);
		await ask(server.daily, CAR.paraphrase);
		await ask(server.daily, CAR.unrelated);

		expect(attachedContents(userTexts(requests[0] ?? [])[0] ?? "")).toEqual([CAR.insurance]);
		// "到期"两个字对得上两条，但向量都不像：关键词分太低，不附（只按关键词的话两条都会附上）。
		expect(attachedContents(userTexts(requests[1] ?? []).at(-1) ?? "")).toEqual([]);
		expect(fake.calls).toContain(`query: ${CAR.paraphrase}`);
	});

	it("只附全局和本对话的；上下文里已经附过的不再附", async () => {
		const dataDir = await tempDataDir();
		const dailyId = await dailyIdOf(dataDir);
		expect(dailyId).not.toBe(2);
		await writeNotes(dataDir, "global.md", "全局笔记", [CAR.insurance]);
		await writeNotes(dataDir, `conversations/${dailyId}.md`, `对话 ${dailyId} 的笔记`, ["车险报价：A 公司 4200 元"]);
		await writeNotes(dataDir, "conversations/2.md", "对话 2 的笔记", ["车险到期前要比价"]);
		const fake = fakeVectorizer({
			[`passage: ${CAR.insurance}`]: [1, 0],
			"passage: 车险报价：A 公司 4200 元": [1, 0],
			"passage: 车险到期前要比价": [1, 0],
			[`query: ${CAR.paraphrase}`]: [1, 0],
			"query: 保单还有什么要注意的？": [1, 0],
		});
		const { server, faux } = await start(dataDir, {}, async () => fake);
		await server.memory.vectorsIdle();
		expect(server.daily.id).toBe(dailyId);
		const requests: (readonly Message[])[] = [];
		faux.setResponses([
			recorded(requests, fauxAssistantMessage("好的")),
			recorded(requests, fauxAssistantMessage("好的")),
		]);
		await ask(server.daily, CAR.paraphrase);
		await ask(server.daily, "保单还有什么要注意的？");

		expect(attachedContents(userTexts(requests[0] ?? [])[0] ?? "").sort()).toEqual(
			[CAR.insurance, "车险报价：A 公司 4200 元"].sort(),
		);
		expect(attachedContents(userTexts(requests[1] ?? []).at(-1) ?? "")).toEqual([]);
	});
});

describe("搜笔记（向量）", () => {
	it("范围里的笔记按打分排，只要分数大于 0 的；一条也没有时按字面再查", async () => {
		const dataDir = await tempDataDir();
		await writeNotes(dataDir, "global.md", "全局笔记", [
			CAR.insurance,
			CAR.inspection,
			"朵朵每周五上钢琴课",
			"团子是一只橘猫",
		]);
		const fake = fakeVectorizer({
			[`passage: ${CAR.insurance}`]: [1, 0],
			// 余弦 0.9：向量分 2/3
			[`passage: ${CAR.inspection}`]: [0.9, Math.sqrt(1 - 0.81)],
			"passage: 朵朵每周五上钢琴课": [0, 1],
			[`query: ${CAR.paraphrase}`]: [1, 0],
		});
		const { server } = await start(dataDir, {}, async () => fake);
		await server.memory.vectorsIdle();

		const found = await server.memory.searchNotes(CAR.paraphrase, undefined, 5);
		expect(found.map((note) => note.content)).toEqual([CAR.insurance, CAR.inspection]);
		// 单个的字切不出关键词、向量也不像：按字面再查一次。
		const literal = await server.memory.searchNotes("猫", ["global"], 5);
		expect(literal.map((note) => note.content)).toEqual(["团子是一只橘猫"]);
	});

	it("不给范围时搜全局和所有对话的笔记；最多 limit 条", async () => {
		const dataDir = await tempDataDir();
		await writeNotes(dataDir, "global.md", "全局笔记", [CAR.insurance]);
		await writeNotes(dataDir, "conversations/1.md", "对话 1 的笔记", ["车险报价：A 公司 4200 元"]);
		await writeNotes(dataDir, "conversations/2.md", "对话 2 的笔记", ["车险到期前要比价"]);
		const fake = fakeVectorizer({
			[`passage: ${CAR.insurance}`]: [1, 0],
			"passage: 车险报价：A 公司 4200 元": [1, 0],
			"passage: 车险到期前要比价": [1, 0],
			[`query: ${CAR.paraphrase}`]: [1, 0],
		});
		const { server } = await start(dataDir, {}, async () => fake);
		await server.memory.vectorsIdle();

		const all = await server.memory.searchNotes(CAR.paraphrase, undefined, 5);
		expect(all.map((note) => note.content).sort()).toEqual(
			[CAR.insurance, "车险报价：A 公司 4200 元", "车险到期前要比价"].sort(),
		);
		expect(await server.memory.searchNotes(CAR.paraphrase, undefined, 2)).toHaveLength(2);
	});
});

describe("记一条后列出相似的（向量）", () => {
	it("看全局和本对话（不只是同一个范围），分数到 0.8 的才列；别的对话的不列；提示加了一句", async () => {
		const dataDir = await tempDataDir();
		const piano = "朵朵每周五下午 4 点在少年宫上钢琴课";
		const added = `${piano}，改到周六上午`;
		// 全局那条和本对话那条切出来的词一样（只差一个句号），关键词分一样；BM25 的大小随笔记的多少和长短变，
		// 词不一样时难说过不过 0.8。
		await writeNotes(dataDir, "global.md", "全局笔记", [
			`${piano}。`,
			"朵朵每周六上午 9 点上游泳课",
			"团子的疫苗明年四月打",
			"家里的宽带 2027-02-28 续费",
			"用户每天早上 7 点跑步",
			"老周是技术负责人",
			"房贷每月 15 号扣款",
			"苏晴不喜欢吃辣",
		]);
		const dailyId = await dailyIdOf(dataDir);
		expect(dailyId).not.toBe(2);
		await writeNotes(dataDir, `conversations/${dailyId}.md`, `对话 ${dailyId} 的笔记`, [piano]);
		await writeNotes(dataDir, "conversations/2.md", "对话 2 的笔记", [`${piano}，在二楼`]);
		const fake = fakeVectorizer({
			[`passage: ${piano}。`]: [1, 0],
			[`passage: ${piano}`]: [1, 0],
			[`passage: ${piano}，在二楼`]: [1, 0],
			"passage: 朵朵每周六上午 9 点上游泳课": [0, 1],
			// 向量和新笔记一样，但一个词都对不上：0.7 分，不到 0.8
			"passage: 团子的疫苗明年四月打": [1, 0],
			[`passage: ${added}`]: [1, 0],
		});
		const { server, faux } = await start(dataDir, {}, async () => fake);
		await server.memory.vectorsIdle();
		faux.setResponses([
			calls(["note", { action: "add", scope: "global", content: added }]),
			fauxAssistantMessage("好的"),
		]);
		await ask(server.daily, "钢琴课改时间了，记一下");

		const [result] = await results(server.daily);
		const lines = result?.text.split("\n") ?? [];
		expect(lines[1]).toBe("这几条可能说的是同一件事；是的话，把旧的改掉或删掉；不是就不用理会，也不用告诉用户：");
		const listed = lines.slice(2).map((line) => line.replace(/^- /, "").replace(/（[^（]+）$/, ""));
		expect(listed.sort()).toEqual([`${piano}。`, piano].sort());
		// 看全局和写它的对话的笔记（规格 3.14）：新笔记是全局的，本对话的那条也列得出来。
		expect(lines.slice(2).some((line) => line.endsWith("本对话，手写）"))).toBe(true);
		expect(fake.calls).toContain(`passage: ${added}`);
	});

	it("最多列 3 条", async () => {
		const dataDir = await tempDataDir();
		const piano = "朵朵每周五下午 4 点在少年宫上钢琴课";
		// 五条切出来的词都一样（只差标点），向量也一样，都够 0.8 分
		const variants = ["。", "！", "；", "？", "……"].map((mark) => `${piano}${mark}`);
		// 别的笔记多一些：几乎每条都有的词，BM25 的分数很低
		const others = Array.from({ length: 30 }, (_, i) => `第 ${i + 10} 号柜子放冬衣`);
		await writeNotes(dataDir, "global.md", "全局笔记", [...variants, ...others]);
		const added = `${piano}，改到周六上午`;
		const fake = fakeVectorizer(Object.fromEntries([...variants, added].map((text) => [`passage: ${text}`, [1, 0]])));
		const { server } = await start(dataDir, {}, async () => fake);
		await server.memory.vectorsIdle();

		const outcome = await server.memory.addNote("global", added, "n1", {
			conversationId: server.daily.id,
			time: Date.now(),
		});
		expect(outcome.kind === "added" ? outcome.similar.length : -1).toBe(3);
	});
});

describe("向量跟着笔记走", () => {
	it("记一条、改一条当场算；删一条连同向量删掉；手工改了的在后台补算，手工删掉的向量也删掉", async () => {
		const dataDir = await tempDataDir();
		const fake = fakeVectorizer({});
		const { server } = await start(dataDir, {}, async () => fake);
		await server.memory.vectorsIdle();
		const writer = { conversationId: server.daily.id, time: Date.now() };

		await server.memory.addNote("global", CAR.insurance, "n1", writer);
		expect(fake.calls).toContain(`passage: ${CAR.insurance}`);
		expect(storedVectors(dataDir).get("n1")).toBe(sha256(CAR.insurance));

		await server.memory.editNote("n1", "车险 2027-04-01 到期", writer);
		expect(fake.calls).toContain("passage: 车险 2027-04-01 到期");
		expect(storedVectors(dataDir).get("n1")).toBe(sha256("车险 2027-04-01 到期"));

		await server.memory.deleteNote("n1");
		expect(storedVectors(dataDir).has("n1")).toBe(false);

		// 手工写进文件的：下一次用到笔记时发现，在后台补算。
		await writeFile(join(dataDir, "memory", "global.md"), "# 全局笔记\n\n- 团子是一只橘猫\n");
		const [cat] = await server.memory.searchNotes("橘猫", ["global"], 5);
		await server.memory.vectorsIdle();
		expect(fake.calls).toContain("passage: 团子是一只橘猫");
		expect(storedVectors(dataDir).get(cat?.id ?? "")).toBe(sha256("团子是一只橘猫"));

		// 手工改了内容：重算；手工删掉：向量也删掉。
		await writeFile(join(dataDir, "memory", "global.md"), "# 全局笔记\n\n- 团子是一只狸花猫\n");
		const [tabby] = await server.memory.searchNotes("狸花猫", ["global"], 5);
		await server.memory.vectorsIdle();
		expect(storedVectors(dataDir).get(tabby?.id ?? "")).toBe(sha256("团子是一只狸花猫"));
		expect(storedVectors(dataDir).has(cat?.id ?? "")).toBe(false);
		await writeFile(join(dataDir, "memory", "global.md"), "# 全局笔记\n\n");
		await server.memory.searchNotes("猫", ["global"], 5);
		expect(storedVectors(dataDir).size).toBe(0);
	});

	it("手工改了一条的内容（编号不变）：在后台重算它的向量", async () => {
		const dataDir = await tempDataDir();
		const fake = fakeVectorizer({});
		const { server } = await start(dataDir, {}, async () => fake);
		await server.memory.vectorsIdle();
		await server.memory.addNote("global", CAR.insurance, "n1", { conversationId: server.daily.id, time: Date.now() });

		// 只改内容那一行，编号和来源那一行不动；长度也变了，后端一定看得出文件变了
		const path = join(dataDir, "memory", "global.md");
		await writeFile(path, (await readFile(path, "utf8")).replace(CAR.insurance, "车险 2027-04-01 到期（换了公司）"));
		const [note] = await server.memory.searchNotes("车险", ["global"], 5);
		await server.memory.vectorsIdle();
		expect(note?.id).toBe("n1");
		expect(fake.calls).toContain("passage: 车险 2027-04-01 到期（换了公司）");
		expect(storedVectors(dataDir).get("n1")).toBe(sha256("车险 2027-04-01 到期（换了公司）"));
	});

	it("改一条时算不出新的向量：不再用旧的向量，留给后台补算", async () => {
		const dataDir = await tempDataDir();
		const fake = fakeVectorizer({
			[`passage: ${CAR.insurance}`]: [1, 0],
			[`query: ${CAR.paraphrase}`]: [1, 0],
		});
		const { server, logs } = await start(dataDir, {}, async () => fake);
		await server.memory.vectorsIdle();
		const writer = { conversationId: server.daily.id, time: Date.now() };
		await server.memory.addNote("global", CAR.insurance, "n1", writer);
		expect((await server.memory.searchNotes(CAR.paraphrase, ["global"], 5)).map((note) => note.id)).toEqual(["n1"]);

		fake.failOn = "钢琴";
		await server.memory.editNote("n1", "朵朵每周五上钢琴课", writer);
		await server.memory.vectorsIdle();
		expect(logs).toContain("算笔记 n1 的向量时出错，留给后台补算：假的向量器出错");
		// 后台也试了一次（这里还是出错，就跳过）
		expect(logs).toContain("补算笔记 n1 的向量时出错，先跳过：假的向量器出错");
		// 车险那个旧的向量不再用：换了说法问车险，找不到改过的这条
		expect(await server.memory.searchNotes(CAR.paraphrase, ["global"], 5)).toEqual([]);
	});

	it("后台补算到一半时笔记被改了：不存旧内容的向量", async () => {
		const dataDir = await tempDataDir();
		await writeNotes(dataDir, "global.md", "全局笔记", ["团子是一只橘猫"]);
		const fake = fakeVectorizer({
			"passage: 团子是一只橘猫": [1, 0],
			"passage: 团子是一只狸花猫": [0, 1],
		});
		const release = fake.hold("passage: 团子是一只橘猫");
		const { server } = await start(dataDir, {}, async () => fake);
		await vi.waitFor(() => expect(fake.calls).toContain("passage: 团子是一只橘猫"));

		const [cat] = await server.memory.searchNotes("橘猫", ["global"], 5);
		await server.memory.editNote(cat?.id ?? "", "团子是一只狸花猫", {
			conversationId: server.daily.id,
			time: Date.now(),
		});
		release();
		await server.memory.vectorsIdle();
		expect(Array.from(storedVector(dataDir, cat?.id ?? "")?.slice(0, 2) ?? [])).toEqual([0, 1]);
	});

	it("索引里坏了的向量（字节数不对、维数不对）不用，重新算", async () => {
		const dataDir = await tempDataDir();
		await writeNotes(dataDir, "global.md", "全局笔记", [CAR.insurance, CAR.inspection]);
		const first = fakeVectorizer({});
		const one = await start(dataDir, {}, async () => first);
		await one.server.memory.vectorsIdle();
		await one.server.close();

		const idOf = new Map([...storedVectors(dataDir)].map(([id, hash]) => [hash, id]));
		const db = new DatabaseSync(join(dataDir, "memory", "index.db"));
		try {
			const put = db.prepare("UPDATE note_vectors SET vector = ? WHERE id = ?");
			put.run(new Uint8Array([1, 2, 3, 4, 5]), idOf.get(sha256(CAR.insurance)) ?? "");
			put.run(new Uint8Array(new Float32Array(100).fill(0.1).buffer), idOf.get(sha256(CAR.inspection)) ?? "");
		} finally {
			db.close();
		}

		const second = fakeVectorizer({});
		const two = await start(dataDir, {}, async () => second);
		await two.server.memory.vectorsIdle();
		expect(second.calls.sort()).toEqual([`passage: ${CAR.inspection}`, `passage: ${CAR.insurance}`].sort());
		expect(two.logs.some((line) => line.startsWith("读取笔记的向量时出错"))).toBe(false);
	});

	it("重启以后从索引里读出来，不重算；模型的名字变了就全部重算", async () => {
		const dataDir = await tempDataDir();
		await writeNotes(dataDir, "global.md", "全局笔记", [CAR.insurance, CAR.inspection]);
		const first = fakeVectorizer({});
		const one = await start(dataDir, {}, async () => first);
		await one.server.memory.vectorsIdle();
		expect(first.calls.filter((call) => call.startsWith("passage:"))).toHaveLength(2);
		await one.server.close();

		const same = fakeVectorizer({});
		const two = await start(dataDir, {}, async () => same);
		await two.server.memory.vectorsIdle();
		expect(same.calls).toEqual([]);
		expect(two.logs.some((line) => line.startsWith("笔记的向量补好了"))).toBe(false);
		await two.server.close();

		const other = fakeVectorizer({}, "fake-2");
		const three = await start(dataDir, {}, async () => other);
		await three.server.memory.vectorsIdle();
		expect(other.calls.sort()).toEqual([`passage: ${CAR.inspection}`, `passage: ${CAR.insurance}`].sort());
	});
});

describe("兜底", () => {
	it("向量器加载失败：记一行日志，这次运行照关键词", async () => {
		const dataDir = await tempDataDir();
		await writeNotes(dataDir, "global.md", "全局笔记", [CAR.insurance]);
		const { server, faux, logs } = await start(dataDir, {}, async () => {
			throw new Error("下载 model_quantized.onnx 失败：ECONNREFUSED");
		});
		await server.memory.vectorsIdle();
		expect(logs).toContain("向量模型用不了，这次运行照关键词找笔记：下载 model_quantized.onnx 失败：ECONNREFUSED");
		const requests: (readonly Message[])[] = [];
		faux.setResponses([recorded(requests, fauxAssistantMessage("好的"))]);
		await ask(server.daily, "我的车险快到期了");
		expect(attachedContents(userTexts(requests[0] ?? [])[0] ?? "")).toEqual([CAR.insurance]);
	});

	it("某一句算向量出错：这一次照关键词，记一行日志；下一句照常用向量", async () => {
		const dataDir = await tempDataDir();
		await writeNotes(dataDir, "global.md", "全局笔记", [CAR.insurance]);
		const fake = fakeVectorizer({
			[`passage: ${CAR.insurance}`]: [1, 0],
			[`query: ${CAR.paraphrase}`]: [1, 0],
		});
		const { server, faux, logs } = await start(dataDir, {}, async () => fake);
		await server.memory.vectorsIdle();
		const requests: (readonly Message[])[] = [];
		faux.setResponses([
			recorded(requests, fauxAssistantMessage("好的")),
			recorded(requests, fauxAssistantMessage("好的")),
		]);
		fake.failOn = "保单";
		await ask(server.daily, CAR.paraphrase);
		fake.failOn = undefined;
		const conversation = await newConversation(server);
		await ask(conversation, CAR.paraphrase);

		// 出错的那一句照关键词：一个词都对不上，不附。
		expect(attachedContents(userTexts(requests[0] ?? [])[0] ?? "")).toEqual([]);
		expect(logs).toContain("算向量时出错，这一次照关键词找笔记：假的向量器出错");
		expect(attachedContents(userTexts(requests[1] ?? [])[0] ?? "")).toEqual([CAR.insurance]);
	});
});

describe("关闭", () => {
	it("向量器还在加载时关闭：中止加载，不等它；不记出错", async () => {
		const dataDir = await tempDataDir();
		let aborted = false;
		const { server, logs } = await start(
			dataDir,
			{},
			(signal) =>
				new Promise((_resolve, reject) => {
					signal.addEventListener("abort", () => {
						aborted = true;
						reject(new Error("下载 model_quantized.onnx 失败：已中止"));
					});
				}),
		);
		await server.close();
		expect(aborted).toBe(true);
		expect(logs.some((line) => line.includes("向量模型用不了"))).toBe(false);
	});

	it("加载到一半时关闭（加载停不下来）：加载好的向量器马上释放，不再使用", async () => {
		const dataDir = await tempDataDir();
		const fake = fakeVectorizer({});
		const { server, logs } = await start(
			dataDir,
			{},
			(signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(fake))),
		);
		await server.close();
		expect(fake.closed).toBe(true);
		expect(logs.some((line) => line.startsWith("向量模型准备好了"))).toBe(false);
	});

	it("关闭时等正在补算的那一条算完、存好，再释放向量器", async () => {
		const dataDir = await tempDataDir();
		await writeNotes(dataDir, "global.md", "全局笔记", ["团子是一只橘猫"]);
		const fake = fakeVectorizer({});
		const release = fake.hold("passage: 团子是一只橘猫");
		const { server } = await start(dataDir, {}, async () => fake);
		await vi.waitFor(() => expect(fake.calls).toContain("passage: 团子是一只橘猫"));

		const closing = server.close();
		// 先让关闭往前走一段，再放行那一条：不等它的话，向量器这时已经被关掉了
		await new Promise((resolve) => setTimeout(resolve, 50));
		release();
		await closing;
		expect(fake.events).toEqual(["算完 passage: 团子是一只橘猫", "关闭"]);
		expect(storedVectors(dataDir).size).toBe(1);
	});

	it("关闭时释放向量器", async () => {
		const dataDir = await tempDataDir();
		const fake = fakeVectorizer({});
		const { server } = await start(dataDir, {}, async () => fake);
		await server.memory.vectorsIdle();
		expect(fake.closed).toBe(false);
		await server.close();
		expect(fake.closed).toBe(true);
	});
});
