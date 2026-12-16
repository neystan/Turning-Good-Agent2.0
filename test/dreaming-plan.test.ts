// 用临时笔记文件、真实的全文索引和可控向量检查分批，假厂商记录第二阶段收到的全部材料。
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { type FauxResponseFactory, fauxAssistantMessage, type Message } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { batches, relatedNotes } from "../src/server/dreaming/batches.ts";
import type { Candidate } from "../src/server/dreaming/extract.ts";
import { planChanges } from "../src/server/dreaming/plan.ts";
import { setDreamModel } from "../src/server/dreaming/task.ts";
import * as scoring from "../src/server/memory/scoring.ts";
import { startServer } from "../src/server/serve.ts";
import { extractForTest } from "./fixtures/dreaming.ts";
import { fakeVectorizer, unit } from "./fixtures/fake-vectorizer.ts";
import { fauxModels } from "./fixtures/faux-models.ts";
import { ask, tempDataDir, userEntryIds } from "./fixtures/memory-server.ts";

const dream = { provider: "faux", modelId: "faux-2" };
const writer = { conversationId: 12, entryId: 8101, time: Date.now() };
const empty = { tgaMdEdits: [], notes: [] };
const ok = fauxAssistantMessage(JSON.stringify(empty));

/** 两阶段共用同一个后端和同一组假模型，可选固定向量和小窗口。 */
async function setup(table?: Record<string, number[]>, contextWindow?: number) {
	const dataDir = await tempDataDir();
	const models = fauxModels({ contextWindow });
	const vectorizer = fakeVectorizer(table ?? {});
	const server = await startServer({
		dataDir,
		port: 0,
		models,
		embedder: table ? async () => vectorizer : undefined,
		log: () => {},
	});
	onTestFinished(() => server.close());
	await server.memory.vectorsIdle();
	const input = { dataDir, models: models.models, model: dream, memory: server.memory, now: Date.now };
	return { server, vectorizer, input, faux: models.faux, memory: server.memory, dataDir };
}

/** 造出程序已经补好来源的候选。 */
function candidate(n: number, content: string, conversationId = 12): Candidate {
	return { id: `c${n}`, entryIds: [8100 + n], content, conversationId: conversationId as ConversationId };
}

/** 收齐异步迭代的每一批，便于一起核对结果和用量。 */
async function collect(iterator: ReturnType<typeof planChanges>) {
	const results = [];
	for await (const batch of iterator) results.push(batch);
	return results;
}

/** 假厂商记录请求，测试在调用完成后独立核对。 */
function capture() {
	const sent: { model: string; messages: Message[] }[] = [];
	/** 从真实厂商接口记录输入，按测试安排返回 JSON。 */
	const reply =
		(value: unknown): FauxResponseFactory =>
		(context, _options, _state, model) => {
			sent.push({ model: model.id, messages: context.messages });
			return fauxAssistantMessage(JSON.stringify(value));
		};
	/** 取出模型真正收到的 JSON 材料。 */
	function payload(i: number) {
		return JSON.parse(String(sent[i].messages[1].content)) as {
			tgaMd: string;
			candidates: { id: string; noteIds: string[] }[];
			notes: { id: string; scope: number | "global"; content: string }[];
		};
	}
	return { sent, reply, payload };
}

describe("相似分批和旧笔记检索", () => {
	it("相似项跨对话优先，同分按顺序，四条相关也不超过三条。每条只算一次笔记向量，不污染正式索引", async () => {
		const texts = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"];
		const cs = texts.map((text, i) => candidate(i + 1, text, i + 1));
		const { memory, vectorizer } = await setup(
			Object.fromEntries([0, 3, 4, 5].map((i) => [`passage: ${texts[i]}`, [1]])),
		);
		const groups = await batches(memory, cs);
		expect(groups.map((group) => group.map((item) => item.candidate.id))).toEqual([
			["c1", "c4", "c5"],
			["c2", "c3", "c6"],
		]);
		for (const group of groups) expect((await relatedNotes(memory, group)).notes).toEqual([]);
		expect(vectorizer.calls).toEqual(texts.map((text) => `passage: ${text}`));
		expect(await memory.searchNotes("alpha", undefined, 10)).toEqual([]);
	});

	it("来自 Router 同一句的候选排在最前，措辞差得多也进同一批；其余按相似度；同一句来的多于两条时先放相似的（C-2 的 6.3）", async () => {
		const { memory } = await setup({ "passage: alpha": [1], "passage: delta": [1], "passage: echo": [1] });
		/** 带来源句的候选。 */
		const from = (n: number, text: string, origins?: number[]) => ({
			...candidate(n, text),
			...(origins ? { origins } : {}),
		});
		const ids = (groups: Awaited<ReturnType<typeof batches>>) =>
			groups.map((group) => group.map((item) => item.candidate.id));
		// c1 和 c4 都来自 Router 的条目 5140（c4 还引用了另一句），措辞完全不同；c3 和 c1 最像，但不是同一句。
		const mixed = await batches(memory, [
			from(1, "alpha", [5140]),
			from(2, "charlie"),
			from(3, "delta"),
			from(4, "bravo", [6000, 5140]),
		]);
		expect(ids(mixed)).toEqual([["c1", "c4", "c3"], ["c2"]]);
		// 同一句来的有四条：先放其中和第一条最像的，剩下的照原来的先后，多出来的进下一批。
		const same = await batches(memory, [
			from(1, "alpha", [5140]),
			from(2, "foxtrot", [5140]),
			from(3, "echo", [5140]),
			from(4, "golf", [5140]),
		]);
		expect(ids(same)).toEqual([["c1", "c3", "c2"], ["c4"]]);
		// 补空位时整组一起放（C-2 整体审查第 1 条）：c2、c4 来自同一句，都不是第一条；c2 和第一条像，被选中时 c4 跟着进来，
		// 不再被和第一条同样像的 c3 挤到下一批。
		const pair = await batches(memory, [
			from(1, "alpha", [100]),
			from(2, "delta", [200]),
			from(3, "echo"),
			from(4, "bravo", [200]),
		]);
		expect(ids(pair)).toEqual([["c1", "c2", "c4"], ["c3"]]);
		// 放不下整组就都留到下一批：c2、c3、c4 连成一组（c3 同时引用了 200 和 300 两句，c4 只有 300），
		// 第一批只剩两个空位，先放不像的 c5，三条一起进第二批。
		const chain = await batches(memory, [
			from(1, "alpha", [100]),
			from(2, "delta", [200]),
			from(3, "echo", [200, 300]),
			from(4, "golf", [300]),
			from(5, "bravo"),
		]);
		expect(ids(chain)).toEqual([
			["c1", "c5"],
			["c2", "c3", "c4"],
		]);
	});

	it("综合分含 0.6，最多五条，两个范围合计。跨候选按编号去重，同文不同号仍保留", async () => {
		const { memory } = await setup({});
		for (let i = 1; i <= 8; i++)
			await memory.addNote(i === 8 ? 34 : i % 2 ? 12 : "global", i < 3 ? "同一正文" : `旧文${i}`, `n${i}`, writer);
		const scores = [0.9, 0.8, 0.7, 0.61, 0.6, 0.599, 0.59];
		const spy = vi.spyOn(scoring, "rank").mockImplementation((_q, pool) => {
			const allowed = new Set(pool.map((item) => item.id));
			return scores.map((score, i) => ({ id: `n${i + 1}`, score })).filter((item) => allowed.has(item.id));
		});
		try {
			const prepared = [1, 2].map((n) => ({ candidate: candidate(n, "测试"), vector: unit(1) }));
			const hits = await relatedNotes(memory, prepared);
			const ids = ["n1", "n2", "n3", "n4", "n5"];
			expect(hits.candidates.map((c) => c.noteIds)).toEqual([ids, ids]);
			expect(hits.notes.map((n) => n.id)).toEqual(ids);
			scores.splice(0, 7, 0.61, 0.6, 0.599);
			expect((await relatedNotes(memory, prepared)).notes.map((n) => n.id)).toEqual(["n1", "n2"]);
			scores.fill(0.9);
			scores.push(0.9, 0.9, 0.9, 0.9, 0.9);
			expect((await relatedNotes(memory, prepared)).notes).toHaveLength(5);
			expect(
				(await relatedNotes(memory, [{ candidate: candidate(3, "测试", 34), vector: unit(1) }])).notes.map(
					(n) => n.id,
				),
			).toEqual(["n2", "n4", "n6", "n8"]);
		} finally {
			spy.mockRestore();
		}
	});

	it("没有向量器仍按关键词分组、检索，排除别的对话和不到首名一半的结果", async () => {
		const { memory } = await setup();
		const text = "orbit violet cactus dolphin";
		await memory.addNote("global", text, "n1", writer);
		await memory.addNote(12, "orbit", "n2", writer);
		await memory.addNote(34, text, "n3", writer);
		for (let i = 4; i <= 14; i++) await memory.addNote("global", `unrelated ${i}`, `n${i}`, writer);
		const groups = await batches(memory, [
			candidate(1, text),
			candidate(2, "lake"),
			candidate(3, "snow"),
			candidate(4, "violet cactus"),
		]);
		expect(groups[0].map((item) => item.candidate.id)).toEqual(["c1", "c4", "c2"]);
		const result = await relatedNotes(memory, groups[0]);
		expect(result.candidates[0].noteIds).toEqual(["n1"]);
		expect(result.notes.map((n) => n.id)).toEqual(["n1"]);
	});
});

describe("第二阶段按批生成方案", () => {
	it("跨批命中同一编号要重查。第一批还在等模型时，日常编辑不用排在模型后面", async () => {
		const { input, faux, memory } = await setup();
		await memory.addNote("global", "海岛项目旧日期", "n9", writer);
		const { reply, payload } = capture();
		const record = reply(empty);
		faux.setResponses([
			async (...args) => {
				await memory.editNote("n9", "海岛项目新日期", writer);
				return record(...args);
			},
			record,
		]);
		const items = [1, 2, 3, 4].map((n) => candidate(n, `海岛项目排期 ${n}`));
		const results = await collect(planChanges(input, items, ctx));
		expect(results.map((r) => r.kind)).toEqual(["ok", "ok"]);
		expect(payload(0).notes).toEqual([{ id: "n9", scope: "global", content: "海岛项目旧日期" }]);
		expect(payload(1).notes).toEqual([{ id: "n9", scope: "global", content: "海岛项目新日期" }]);
	});

	it("缩小后只提供剩下的候选和命中，单条仍截断时丢弃残缺方案", async () => {
		const { input, faux, memory } = await setup();
		await memory.addNote("global", "金星项目笔记", "n11", writer);
		await memory.addNote("global", "木星项目笔记", "n12", writer);
		const { reply, payload } = capture();
		const clipped = fauxAssistantMessage(JSON.stringify(empty), { stopReason: "length" });
		faux.setResponses([clipped, reply(empty), clipped]);
		const result = await collect(planChanges(input, [candidate(1, "金星"), candidate(2, "木星")], ctx));
		expect(result.map((r) => [r.kind, r.usage.length])).toEqual([
			["ok", 2],
			["failed", 1],
		]);
		expect(payload(0).notes.map((n) => n.id)).toEqual(["n11"]);
		expect(result[1].candidates.map((c) => c.id)).toEqual(["c2"]);
	});
	it("从对话原文到青禾项目两批方案。第二批读新档案和旧笔记，不把原话、来源行、工具发给模型", async () => {
		const items = ["青禾演示改到20日", "青禾演示要30条订单", "只有青禾用蓝封面", "回答先说结论"];
		const { server, input, dataDir, faux, memory } = await setup({
			"passage: 青禾演示改到20日": [1],
			"passage: 青禾演示要30条订单": [1],
			"passage: 只有青禾用蓝封面": [0, 1],
			"passage: 回答先说结论": [0, 0, 1],
			"passage: 青禾原定18日演示": [1],
			"passage: 所有项目用蓝色封面": [0, 1],
			"passage: 原来偏好": [0, 0, 1],
			"passage: 先给结论": [0, 0, 1],
		});
		const { daily, harness } = server;
		await setDreamModel(harness, server.dreaming, dream, Date.now);
		faux.setResponses([fauxAssistantMessage("只在第一阶段出现的回答")]);
		await ask(daily, "确认演示改期、测试订单、封面及回答方式");
		const [id] = await userEntryIds(daily);
		faux.setResponses([
			fauxAssistantMessage(JSON.stringify({ candidates: items.map((content) => ({ content, entryIds: [id] })) })),
		]);
		const extracted = await extractForTest(server, dataDir, input.models);
		expect(extracted.candidates).toHaveLength(4);
		await memory.addNote(daily.id, "青禾原定18日演示", "n102", writer);
		await memory.addNote("global", "所有项目用蓝色封面", "n103", writer);
		await memory.addNote("global", "原来偏好", "n101", writer);
		const path = join(dataDir, "TGA.md");
		await writeFile(path, "## 用户\n旧档案\n");
		const { sent, reply, payload } = capture();
		faux.setResponses([
			reply({
				tgaMdEdits: [],
				notes: [
					{ action: "edit", id: "n102", from: ["c1"], content: "青禾演示在20日" },
					{ action: "add", scope: "conversation", from: ["c2"], content: "30条虚构订单" },
					{ action: "edit", id: "n103", scope: "conversation", from: ["c3"], content: "蓝色封面只用于青禾项目" },
				],
			}),
			reply({
				tgaMdEdits: [{ oldText: "偏好中文", newText: "偏好中文\n先给结论", from: ["c4", "n101"] }],
				notes: [{ action: "delete", id: "n101" }],
			}),
		]);
		const iterator = planChanges(input, extracted.candidates, ctx);
		const first = await iterator.next();
		expect(first.value).toMatchObject({
			kind: "ok",
			plan: {
				notes: [
					{ action: "edit", id: "n102", scope: daily.id, content: "青禾演示在20日" },
					{ action: "add", scope: daily.id, from: ["c2"] },
					{ action: "edit", scope: daily.id, id: "n103" },
				],
			},
		});
		expect(sent).toHaveLength(1);
		expect(payload(0).notes.map((note) => note.id)).toEqual(["n102", "n103"]);
		expect(payload(0).candidates.map((c) => c.noteIds)).toEqual([["n102"], ["n102"], ["n103"]]);
		// 模拟下一批开始前日常工具和开发者分别更新笔记及档案。
		await memory.editNote("n101", "先给结论", writer);
		const current = "## 用户\n偏好中文\n## TGA\n保留\n";
		await writeFile(path, current);
		const global = join(dataDir, "memory", "global.md");
		const before = await readFile(global, "utf8");
		const second = await iterator.next();
		expect(second.value).toMatchObject({
			kind: "ok",
			plan: { nextTgaMd: "## 用户\n偏好中文\n先给结论\n## TGA\n保留\n", notes: [{ action: "delete", id: "n101" }] },
		});
		expect(payload(1).tgaMd).toBe(current);
		expect(payload(1).notes).toEqual([{ id: "n101", scope: "global", content: "先给结论" }]);
		expect((await iterator.next()).done).toBe(true);
		for (const { model, messages } of sent) {
			expect(model).toBe("faux-2");
			expect(messages.map((m) => m.role)).toEqual(["system", "user"]);
			expect(messages[0]).not.toHaveProperty("toolsAdded");
			const rules = JSON.stringify(messages[0]);
			expect(rules).toContain("同时修正正文和 scope");
			expect(rules).toContain("优先写进 TGA.md 的 ## 用户");
			expect(rules).toContain("分别查询的事实分开记录");
			expect(rules).toContain("不要为了补充背景或使内容更完整而重复记录");
			expect(rules).toContain("避免将它们合并成综合性摘要");
			expect(JSON.stringify(messages)).not.toMatch(/entryIds|sources|只在第一阶段出现的回答|确认演示改期/);
		}
		expect(await readFile(global, "utf8")).toBe(before);
		expect(await readFile(path, "utf8")).toBe(current);
	});

	it("无候选不调用，空方案合法。截断先缩小批次，来源错误只纠正一次，下一批仍继续", async () => {
		const { input, faux } = await setup();
		expect(await collect(planChanges(input, [], ctx))).toEqual([]);
		expect(faux.state.callCount).toBe(0);
		const { sent, reply, payload } = capture();
		const bad = { notes: [{ action: "delete", id: "n99" }], tgaMdEdits: [] };
		faux.setResponses([
			fauxAssistantMessage(JSON.stringify(empty), { stopReason: "length" }),
			reply(bad),
			reply(bad),
			reply(empty),
		]);
		const results = await collect(
			planChanges(
				input,
				[1, 2, 3].map((i) => candidate(i, `候选${i}`)),
				ctx,
			),
		);
		expect(results.map((r) => [r.kind, r.candidates.length, r.usage.length])).toEqual([
			["failed", 2, 3],
			["ok", 1, 1],
		]);
		expect(sent).toHaveLength(3);
		expect(payload(0).candidates.map((c) => c.id)).toEqual(["c1", "c2"]);
		expect(payload(2).candidates.map((c) => c.id)).toEqual(["c3"]);
	});
	it("全局或来源对话的笔记文件读不了：不发方案请求，停下并留下全部候选。文件不存在时照常请求", async () => {
		const { input, faux, memory, dataDir } = await setup();
		const { sent, reply } = capture();
		await memory.addNote("global", "百合花周六浇水", "n13", writer);
		await memory.addNote(12, "银杏树每月施肥", "n14", writer);
		const cs = [candidate(1, "百合花周六浇水"), candidate(2, "另一件事")];
		const broken = Buffer.from([0x2d, 0x20, 0xd3, 0xc3, 0x0a]);
		for (const name of ["global.md", join("conversations", "12.md")]) {
			const path = join(dataDir, "memory", name);
			const good = await readFile(path);
			await writeFile(path, broken);
			faux.setResponses([reply(empty)]);
			const stopped = await collect(planChanges(input, cs, ctx));
			expect(stopped).toEqual([{ kind: "stop", reason: "读取档案或相关笔记失败", candidates: cs, usage: [] }]);
			expect(sent).toHaveLength(0);
			await writeFile(path, good);
		}
		// 修好以后照常；候选来自没有独享笔记文件的对话 13 也照常。
		faux.setResponses([reply(empty)]);
		const results = await collect(planChanges(input, [...cs, candidate(3, "第三件事", 13)], ctx));
		expect(results.map((r) => r.kind)).toEqual(["ok"]);
		expect(sent).toHaveLength(1);
	});
	it("窗口不够时完整保留单条，能放下的后续候选仍可提方案。认证失败停止且留下未处理范围", async () => {
		const { input, faux } = await setup(undefined, 8000);
		const { reply, payload } = capture();
		faux.setResponses([reply(empty)]);
		const long = candidate(1, "超长".repeat(5000));
		const results = await collect(planChanges(input, [long, candidate(2, "另一件事")], ctx));
		expect(results.map((r) => [r.kind, r.usage.length])).toEqual([
			["failed", 0],
			["ok", 1],
		]);
		expect(results[0].candidates).toEqual([long]);
		expect(payload(0).candidates[0].id).toBe("c2");
		faux.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 unauthorized 私有报错" }),
			ok,
		]);
		const cs = [1, 2, 3, 4].map((i) => candidate(i, `内容${i}`));
		const failed = await collect(planChanges(input, cs, ctx));
		expect(failed).toHaveLength(1);
		expect(failed[0]).toMatchObject({ kind: "stop", candidates: cs });
		expect(JSON.stringify(failed)).not.toContain("私有报错");
		expect(faux.getPendingResponseCount()).toBe(1);
	});
});
