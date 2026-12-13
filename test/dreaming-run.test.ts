// 从选模型和真实任务唤醒到第二天及重启。临时目录和假厂商，所有原话均为虚构。
import { appendFile, chmod, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { type FauxResponseFactory, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { appendReport, countUsage, type Report, totals } from "../src/server/dreaming/report.ts";
import { DreamingDoc, setDreamModel } from "../src/server/dreaming/task.ts";
import type { Server } from "../src/server/serve.ts";
import * as atomic from "../src/shared/atomic-write.ts";
import { FakeClock } from "./fixtures/fake-clock.ts";
import { ask, entries, newConversation, start, tempDataDir, userEntryIds } from "./fixtures/memory-server.ts";
import { connect } from "./fixtures/test-client.ts";

const dream = { provider: "faux", modelId: "faux-2" };
const empty = { tgaMdEdits: [], notes: [] };
/** 取本地凌晨三点。 */
function day(n: number) {
	return new Date(2026, 11, n, 3).getTime();
}
/** 生成假厂商的结构化记录。 */
function json(value: unknown) {
	return fauxAssistantMessage(JSON.stringify(value));
}
/** 等真实调度再次进入睡眠，不能只等简报出现。 */
async function asleep(server: Server, until: number) {
	await vi.waitFor(
		async () => {
			const task = await server.harness.commit(
				async (tx) => (await tx.scanTasks({ kind: "tga.dreaming" }, 2)).items[0],
				ctx,
			);
			expect(task?.state).toMatchObject({ status: "sleeping", until });
		},
		{ timeout: 4000, interval: 25 },
	);
}
/** 每行都必须是完整的简报。 */
async function reports(dir: string): Promise<Report[]> {
	return (await readFile(join(dir, "dreaming.jsonl"), "utf8"))
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line));
}
/** 通过网关选整理模型，写入一轮有真实条目编号的问答。 */
async function setup() {
	const dir = await tempDataDir();
	const clock = new FakeClock(day(13) - 10_000);
	const { server, faux, logs } = await start(dir, {}, undefined, clock.options);
	const client = await connect(server.port, server.token);
	expect(await client.request({ type: "setDreamModel", model: dream })).toMatchObject({ ok: true });
	await asleep(server, day(13));
	faux.setResponses([fauxAssistantMessage("订单准备好了")]);
	await ask(server.root, "青禾演示改为20日，用30条订单");
	const [user] = await userEntryIds(server.root);
	const answer = (await entries(server.root)).find((e) => e.kind === "pi.assistant")!.id;
	const writer = { conversationId: server.root.id, entryId: user, time: clock.now };
	return { dir, clock, server, faux, logs, client, writer, user, answer, memory: server.memory };
}

describe("定时整理和恢复", () => {
	it("全局与独享同时互换，合并两个手写来源后再拆分，写后编号、来源和索引均可重读", async () => {
		const { server, dir, clock, user, answer, writer, memory, faux } = await setup();
		const id = server.root.id;
		await memory.addNote("global", "青禾演示海报甲", "n31", writer);
		await memory.addNote(id, "青禾演示海报乙", "n32", writer);
		await appendFile(join(dir, "memory", "global.md"), "- 青禾演示海报丙\n- 青禾演示海报丁\n");
		const hands = (await memory.searchNotes("青禾演示海报", ["global"], 10))
			.filter((n) => n.id.startsWith("h"))
			.map((n) => n.id);
		expect(hands).toHaveLength(2);
		faux.setResponses([
			json({ candidates: [{ content: "青禾演示海报", entryIds: [user, answer] }] }),
			json({
				...empty,
				notes: [
					{ action: "edit", id: "n31", scope: "conversation", from: ["c1"] },
					{ action: "edit", id: "n32", scope: "global", from: ["c1"] },
					...hands.map((id) => ({ action: "delete", id })),
					{ action: "add", scope: "global", from: [...hands, "c1"], content: "合并海报上半部" },
					{ action: "add", scope: "conversation", from: ["c1", ...hands], content: "合并海报下半部" },
				],
			}),
		]);
		await clock.advanceTo(day(13));
		await asleep(server, day(14));
		expect(await reports(dir)).toMatchObject([{ status: "completed", notes: { added: 2, deleted: 2, edited: 2 } }]);
		const actual = await memory.searchNotes("海报", undefined, 10);
		expect(actual).toHaveLength(4);
		expect(actual.find((n) => n.id === "n31")?.scope).toBe(id);
		expect(actual.find((n) => n.id === "n32")?.scope).toBe("global");
		for (const n of actual.filter((n) => n.content.includes("合并")))
			expect(n.sources.filter((s) => s.kind === "手写").map((s) => s.id)).toEqual(hands);
	});
	it("两阶段实际落盘，保留模型汇报、多个来源和格式。重启后能搜，新旧范围分开，空闲日不计费", async () => {
		const { dir, clock, server, faux, client, memory, writer, user, answer } = await setup();
		const tga = join(dir, "TGA.md");
		await writeFile(tga, "\uFEFF## 用户\r\n偏好中文\r\n## TGA\r\n保留身份\r\n");
		if (process.platform !== "win32") await chmod(tga, 0o640);
		await memory.addNote("global", "青禾演示原定18日", "n21", writer);
		const source = join(dir, "memory", "global.md");
		await appendFile(source, "其他说明\n- 偏好简短回答\n");
		const hand = (await memory.searchNotes("偏好简短回答", ["global"], 1))[0];
		const before = await entries(server.root);
		faux.setResponses([
			json({
				candidates: [
					{ content: "青禾演示原定18日改到20日", entryIds: [user] },
					{ content: "青禾演示准备30条订单", entryIds: [user, answer] },
					{ content: "偏好简短回答", entryIds: [user] },
				],
			}),
			json({
				notes: [
					{ action: "edit", id: "n21", scope: "conversation", from: ["c1"], content: "青禾演示日期为20日" },
					{ action: "add", scope: "conversation", from: ["c2", "c1"], content: "青禾演示使用30条订单" },
					{ action: "add", scope: "global", from: ["c2"], content: "订单已准备完成" },
					{ action: "delete", id: hand.id },
				],
				tgaMdEdits: [{ oldText: "偏好中文", newText: "偏好中文\n偏好简短回答", from: ["c3", hand.id] }],
			}),
		]);
		await clock.advanceTo(day(13));
		await asleep(server, day(14));
		expect(await entries(server.root)).toEqual(before);
		expect(await readFile(tga, "utf8")).toBe("\uFEFF## 用户\r\n偏好中文\r\n偏好简短回答\r\n## TGA\r\n保留身份\r\n");
		if (process.platform !== "win32") expect((await stat(tga)).mode & 0o777).toBe(0o640);
		const global = await readFile(source, "utf8");
		expect(global).toContain("其他说明");
		expect(global).not.toMatch(/18日|偏好简短回答|n21/);
		const local = await memory.searchNotes("青禾演示", [server.root.id], 10);
		expect(local).toHaveLength(2);
		expect(local.find((n) => n.id === "n21")?.content).toBe("青禾演示日期为20日");
		const order = local.find((n) => n.id !== "n21")!;
		expect(order.sources.map((s) => (s.kind === "手写" ? 0 : s.entryId))).toEqual([user, answer]);
		const state = await server.harness.snapshot(DreamingDoc, ctx);
		expect(state?.profile?.[0].sources).toContainEqual({ kind: "手写", id: hand.id });
		expect(state?.active).toBeUndefined();
		expect(state?.pending).toBeUndefined();
		expect(await reports(dir)).toMatchObject([
			{
				status: "completed",
				messages: 2,
				candidates: 3,
				modelCalls: 2,
				notes: { added: 2, edited: 1, deleted: 1 },
				tgaMd: { added: 1, edited: 0, deleted: 0 },
			},
		]);
		expect(JSON.stringify(await reports(dir))).not.toMatch(/青禾|订单|偏好/);
		await client.close();
		await server.close();
		clock.jumpTo(day(17));
		const next = await start(dir, {}, undefined, clock.options);
		await asleep(next.server, day(18));
		expect(next.faux.state.callCount).toBe(0);
		expect((await reports(dir)).map((r) => r.status)).toEqual(["completed", "idle"]);
		expect(await next.server.memory.searchNotes("青禾演示", ["global"], 10)).toEqual([]);
		expect(await next.server.memory.searchNotes("青禾演示", [server.root.id], 10)).toContainEqual(order);
	});

	it("第二批失败仍写第三批，第二晚只重做失败批次。纠正、重试用量独立累计", async () => {
		const { dir, clock, server, faux, user } = await setup();
		const seen: string[][] = [];
		/** 只为当前批的每条候选新增一条，核对有无重复处理。 */
		const save: FauxResponseFactory = ({ messages }) => {
			const items = JSON.parse(String(messages[1].content)).candidates as { id: string; content: string }[];
			seen.push(items.map((c) => c.content));
			return json({
				...empty,
				notes: items.map((c) => ({ action: "add", from: [c.id], content: c.content, scope: "global" })),
			});
		};
		const candidates = Array.from({ length: 7 }, (_, i) => ({ entryIds: [user], content: `第${i}条独立候选` }));
		faux.setResponses([json({ candidates }), save, json({}), json({}), save, save]);
		await clock.advanceTo(day(13));
		await asleep(server, day(14));
		const pending = (await server.harness.snapshot(DreamingDoc, ctx))?.pending;
		expect(pending?.groups.map((g) => g.length)).toEqual([3]);
		await clock.advanceTo(day(14));
		await asleep(server, day(15));
		expect(await reports(dir)).toMatchObject([
			{ status: "partial", modelCalls: 5, failedBatches: 1, notes: { added: 4 } },
			{ status: "completed", modelCalls: 1, failedBatches: 0, notes: { added: 3 } },
		]);
		expect(seen.flat().sort()).toEqual(candidates.map((c) => c.content));
		expect((await server.harness.snapshot(DreamingDoc, ctx))?.pending).toBeUndefined();
		expect(await server.memory.searchNotes("独立候选", ["global"], 10)).toHaveLength(7);
	});

	it("同一晚既重试旧批又提取新原话，两次新增的正式编号不同", async () => {
		const { dir, clock, server, faux, user } = await setup();
		/** 每批只取自己的候选，不假定重试或新提取从哪个临时编号开始。 */
		const save: FauxResponseFactory = ({ messages }) => {
			const [item] = JSON.parse(String(messages[1].content)).candidates;
			return json({ ...empty, notes: [{ action: "add", from: [item.id], content: item.content, scope: "global" }] });
		};
		faux.setResponses([json({ candidates: [{ entryIds: [user], content: "演示日期" }] }), json({}), json({})]);
		await clock.advanceTo(day(13));
		await asleep(server, day(14));
		faux.setResponses([fauxAssistantMessage("已知悉")]);
		await ask(server.root, "演示时间定在上午");
		const [, second] = await userEntryIds(server.root);
		faux.setResponses([save, json({ candidates: [{ entryIds: [second], content: "演示时间" }] }), save]);
		await clock.advanceTo(day(14));
		await asleep(server, day(15));
		expect((await reports(dir))[1]).toMatchObject({ status: "completed", notes: { added: 2 } });
		const notes = await server.memory.searchNotes("演示", ["global"], 10);
		expect(new Set(notes.map((note) => note.id)).size).toBe(2);
	});

	it("同一晚锁定模型和截止点，前台不阻塞。手工改动使整批失效，第二晚用新模型和新材料", async () => {
		const { dir, clock, server, faux, user, writer, memory } = await setup();
		await memory.addNote("global", "青禾演示原稿", "n13", writer);
		const entered = Promise.withResolvers<void>(),
			release = Promise.withResolvers<void>();
		const models: string[] = [];
		faux.setResponses([
			json({ candidates: [{ entryIds: [user], content: "青禾演示改期" }] }),
			async (_ctx, _opts, _state, model) => {
				models.push(model.id);
				entered.resolve();
				await release.promise;
				return json({
					...empty,
					notes: [
						{ action: "delete", id: "n13" },
						{ action: "add", from: ["c1"], scope: "global", content: "不能写入" },
					],
				});
			},
			fauxAssistantMessage("新回答"),
			(request, _opts, _state, model) => {
				models.push(model.id);
				return JSON.stringify(request.messages).includes("修改后") ? json(empty) : json({});
			},
			json({ candidates: [] }),
		]);
		await clock.advanceTo(day(13));
		await entered.promise;
		try {
			await setDreamModel(server.harness, { provider: "faux", modelId: "faux-1" }, clock.options.now);
			await memory.editNote("n13", "青禾演示修改后", writer);
			await ask(server.root, "本轮之后");
		} finally {
			release.resolve();
		}
		await asleep(server, day(14));
		expect(await readFile(join(dir, "memory", "global.md"), "utf8")).not.toContain("不能写入");
		expect((await server.harness.snapshot(DreamingDoc, ctx))?.pending?.groups).toHaveLength(1);
		await clock.advanceTo(day(14));
		await asleep(server, day(15));
		expect(models).toEqual(["faux-2", "faux-1"]);
		expect(await reports(dir)).toMatchObject([
			{ status: "failed", messages: 2 },
			{ status: "completed", messages: 2, modelCalls: 2 },
		]);
	});

	it("开发者只改笔记正文，编号、来源和归属都不变时也不能覆盖", async () => {
		const { dir, clock, server, faux, user, writer, memory } = await setup();
		await memory.addNote("global", "青禾演示原稿", "n13", writer);
		const path = join(dir, "memory", "global.md");
		const original = await readFile(path, "utf8");
		const manual = original.replace("青禾演示原稿", "青禾演示手工定稿");
		faux.setResponses([
			json({ candidates: [{ entryIds: [user], content: "青禾演示改期" }] }),
			async () => {
				await writeFile(path, manual);
				return json({ ...empty, notes: [{ action: "delete", id: "n13" }] });
			},
		]);
		await clock.advanceTo(day(13));
		await asleep(server, day(14));
		expect(await readFile(path, "utf8")).toBe(manual);
		expect(await reports(dir)).toMatchObject([{ status: "failed", failedBatches: 1 }]);
	});

	it("全局改为独享后，其他对话已附上的旧记录也清掉", async () => {
		const { clock, server, faux, user, writer, memory } = await setup();
		await memory.addNote("global", "青禾演示封面", "n14", writer);
		const other = await newConversation(server);
		faux.setResponses([fauxAssistantMessage("知道了")]);
		await ask(other, "青禾演示封面");
		const ids = await userEntryIds(other);
		expect(await memory.attachedNotes(other.id, ids)).toMatchObject([{ notes: [{ id: "n14" }] }]);
		faux.setResponses([
			json({ candidates: [{ entryIds: [user], content: "青禾演示封面" }] }),
			json({ candidates: [] }),
			json({ ...empty, notes: [{ action: "edit", id: "n14", scope: "conversation", from: ["c1"] }] }),
		]);
		await clock.advanceTo(day(13));
		await asleep(server, day(14));
		expect(await memory.searchNotes("青禾演示封面", [server.root.id], 1)).toMatchObject([{ id: "n14" }]);
		expect(await memory.attachedNotes(other.id, ids)).toEqual([]);
	});

	it("第一阶段失败单独保留，重启后没有新消息也会重读该段，认证报错不进简报", async () => {
		const { dir, clock, server, faux, client } = await setup();
		faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 unauthorized 私有报错" })]);
		await clock.advanceTo(day(13));
		await asleep(server, day(14));
		expect((await server.harness.snapshot(DreamingDoc, ctx))?.pending?.ranges).toHaveLength(1);
		expect(JSON.stringify(await reports(dir))).not.toContain("私有报错");
		await client.close();
		await server.close();
		const restarted = await start(dir, {}, undefined, clock.options);
		restarted.faux.setResponses([json({ candidates: [] })]);
		await clock.advanceTo(day(14));
		await asleep(restarted.server, day(15));
		expect(await reports(dir)).toMatchObject([
			{ status: "failed" },
			{ status: "completed", messages: 2, modelCalls: 1 },
		]);
	});

	it.each([1, 2])("改名第 %i 个文件后中断，重启沿用原编号补齐文件、索引和进度", async (cut) => {
		const { dir, clock, server, faux, user, client } = await setup();
		faux.setResponses([
			json({ candidates: [{ entryIds: [user], content: "演示记录" }] }),
			json({
				tgaMdEdits: [{ oldText: "", newText: "## 用户\n中文", from: ["c1"] }],
				notes: [{ action: "add", scope: "global", content: "演示记录", from: ["c1"] }],
			}),
		]);
		const original = atomic.writeAtomically;
		let writes = 0;
		const spy = vi.spyOn(atomic, "writeAtomically").mockImplementation(async (...args) => {
			await original(...args);
			if (++writes === cut) throw new Error("模拟中断");
		});
		try {
			await clock.advanceTo(day(13));
			await asleep(server, day(13) + 60_000);
		} finally {
			spy.mockRestore();
		}
		const active = (await server.harness.snapshot(DreamingDoc, ctx))?.active;
		expect(active?.writing).toBeDefined();
		await client.close();
		await server.close();
		const next = await start(dir, {}, undefined, clock.options);
		await clock.advanceTo(day(13) + 60_000);
		await asleep(next.server, day(14));
		expect(next.faux.state.callCount).toBe(0);
		expect(await reports(dir)).toMatchObject([
			{ runId: active!.id, status: "completed", modelCalls: 2, notes: { added: 1 } },
		]);
		const notes = await next.server.memory.searchNotes("演示记录", ["global"], 10);
		expect(notes).toHaveLength(1);
		expect(JSON.stringify(active?.writing)).toContain(notes[0].id);
		expect(await readFile(join(dir, "TGA.md"), "utf8")).toBe("## 用户\n中文\n");
	});
});

it("简报只追加一次，修好不完整末行。缓存计入输入，未知价格和缺失用量分开标记", async () => {
	const dir = await tempDataDir();
	const usage = totals();
	const sample = fauxAssistantMessage("示例").usage;
	countUsage(usage, [
		{ ...sample, input: 4, cacheRead: 3, cacheWrite: 2, output: 5, cost: { ...sample.cost, total: 0.12 } },
	]);
	expect(usage).toMatchObject({ inputTokens: 9, outputTokens: 5, estimatedCostUsd: 0.12, incompleteUsage: false });
	countUsage(usage, [
		{ ...sample, input: 2, cacheRead: 0, cacheWrite: 0, output: 1, cost: { ...sample.cost, total: 0 } },
	]);
	expect(usage).toMatchObject({ estimatedCostUsd: null, incompleteUsage: false });
	countUsage(usage, [{ ...sample, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }]);
	expect(usage.incompleteUsage).toBe(true);
	const summary: Report = {
		...usage,
		runId: "d1",
		startedAt: "开始",
		endedAt: "结束",
		status: "completed",
		conversations: 1,
		failedBatches: 0,
	};
	const path = join(dir, "dreaming.jsonl");
	await writeFile(path, '{"runId":');
	await appendReport(dir, summary);
	await appendReport(dir, summary);
	await appendFile(path, '{"runId":"d2"');
	await appendReport(dir, { ...summary, runId: "d2" });
	await appendFile(path, JSON.stringify({ ...summary, runId: "d3" }));
	await appendReport(dir, { ...summary, runId: "d3" });
	expect((await reports(dir)).map((r) => r.runId)).toEqual(["d1", "d2", "d3"]);
});
