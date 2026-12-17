// 从选模型和真实任务唤醒到第二天及重启。临时目录和假厂商，所有原话均为虚构。
import { appendFile, chmod, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { type FauxResponseFactory, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { DEFAULT_RETRY_POLICY } from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import { appendReport, countUsage, type Report, totals } from "../src/server/dreaming/report.ts";
import { requestJson } from "../src/server/dreaming/request.ts";
import { DreamingDoc, setDreamModel } from "../src/server/dreaming/task.ts";
import { dispatchContent } from "../src/server/router/dispatch.ts";
import type { Server } from "../src/server/serve.ts";
import * as atomic from "../src/shared/atomic-write.ts";
import { FakeClock } from "./fixtures/fake-clock.ts";
import { fauxModels } from "./fixtures/faux-models.ts";
import { ask, calls, entries, newConversation, start, tempDataDir, userEntryIds } from "./fixtures/memory-server.ts";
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
/** 一份简报里档案增、改、删的行数合计。 */
function profileChanges(report: Report | undefined) {
	const { added, edited, deleted } = report?.tgaMd ?? { added: 0, edited: 0, deleted: 0 };
	return added + edited + deleted;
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
	await ask(server.daily, "青禾演示改为20日，用30条订单");
	const [user] = await userEntryIds(server.daily);
	const answer = (await entries(server.daily)).find((e) => e.kind === "pi.assistant")!.id;
	const writer = { conversationId: server.daily.id, entryId: user, time: clock.now };
	return { dir, clock, server, faux, logs, client, writer, user, answer, memory: server.memory };
}

describe("定时整理和恢复", () => {
	it.each(["纠正", "写入"])("模型回答前关闭再开启，不继续旧轮的%s", async (kind) => {
		const { server, client, dir, clock, faux, user } = await setup();
		const entered = Promise.withResolvers<void>(),
			release = Promise.withResolvers<void>();
		faux.setResponses([
			json({ candidates: [{ entryIds: [user], content: "演示要求" }] }),
			async () => {
				entered.resolve();
				await release.promise;
				return kind === "纠正"
					? json({})
					: json({ ...empty, notes: [{ action: "add", scope: "global", from: ["c1"], content: "不应写入" }] });
			},
			json(empty),
		]);
		await clock.advanceTo(day(13));
		await entered.promise;
		try {
			expect(await client.request({ type: "setDreamModel", model: null })).toMatchObject({ ok: true });
			expect(await client.request({ type: "setDreamModel", model: dream })).toMatchObject({ ok: true });
		} finally {
			release.resolve();
		}
		await asleep(server, day(14));
		expect(faux.getPendingResponseCount()).toBe(1);
		expect(await reports(dir)).toMatchObject([{ modelCalls: 2, notes: { added: 0 } }]);
		const state = await server.harness.snapshot(DreamingDoc, ctx);
		expect(state?.pending).toBeUndefined();
		expect(state?.active).toBeUndefined();
		expect(await server.memory.searchNotes("不应写入", ["global"], 10)).toEqual([]);
	});

	it("候选已失败两轮，第三次回答时关闭整理不计为失败或放弃", async () => {
		const { server, clock, client, dir, faux, user } = await setup();
		faux.setResponses([
			json({ candidates: [{ entryIds: [user], content: "演示要求" }] }),
			json({}),
			json({}),
			json({}),
			json({}),
		]);
		for (const n of [13, 14]) {
			await clock.advanceTo(day(n));
			await asleep(server, day(n + 1));
		}
		expect((await server.harness.snapshot(DreamingDoc, ctx))?.pending?.groups[0][0].attempts).toBe(2);
		faux.setResponses([
			async () => {
				await client.request({ type: "setDreamModel", model: null });
				return json({ ...empty, notes: [{ action: "add", scope: "global", from: ["c1"], content: "不应写入" }] });
			},
		]);
		await clock.advanceTo(day(15));
		await asleep(server, day(16));
		const state = await server.harness.snapshot(DreamingDoc, ctx);
		expect(state?.model).toBeUndefined();
		expect(state?.pending).toBeUndefined();
		expect(state?.active).toBeUndefined();
		expect((await reports(dir)).at(-1)).toMatchObject({
			reason: "已关闭记忆整理",
			failedBatches: 0,
			droppedBatches: 0,
			modelCalls: 1,
			notes: { added: 0 },
		});
		expect(await server.memory.searchNotes("不应写入", ["global"], 10)).toEqual([]);
	});

	it("关闭时只补齐已经保存的跨文件清单，不再请求下一批", async () => {
		const { server, client, dir, clock, faux, user } = await setup();
		const candidates = Array.from({ length: 4 }, (_, i) => ({ entryIds: [user], content: `示例${i}` }));
		faux.setResponses([
			json({ candidates }),
			json({
				tgaMdEdits: [{ oldText: "", newText: "## 用户\n偏好中文", from: ["c1"] }],
				notes: [{ action: "add", scope: "global", content: "演示记录", from: ["c1"] }],
			}),
			json(empty),
		]);
		const original = atomic.writeAtomically;
		const spy = vi.spyOn(atomic, "writeAtomically").mockImplementationOnce(async (...args) => {
			await original(...args);
			throw new Error("模拟首个文件已写入");
		});
		try {
			await clock.advanceTo(day(13));
			await asleep(server, day(13) + 60000);
		} finally {
			spy.mockRestore();
		}
		expect(await client.request({ type: "setDreamModel", model: null })).toMatchObject({ ok: true });
		await clock.advanceTo(day(13) + 60000);
		await asleep(server, day(14));
		expect(await readFile(join(dir, "TGA.md"), "utf8")).toContain("偏好中文");
		expect(await server.memory.searchNotes("演示记录", ["global"], 10)).toMatchObject([{ id: "d1" }]);
		const state = await server.harness.snapshot(DreamingDoc, ctx);
		expect(state?.profile?.spans).toHaveLength(1);
		expect(state?.lastNote).toBe(1);
		expect(state?.active).toBeUndefined();
		expect(state?.pending).toBeUndefined();
		expect(state?.model).toBeUndefined();
		expect(faux.getPendingResponseCount()).toBe(1);
	});

	it.each(["笔记", "笔记和档案"])(
		"档案写成后中断，等重试时%s被改：整批留到下次重判；档案没再动就保留已写文字的来源",
		async (touched) => {
			const { server, dir, clock, faux, user, memory, writer } = await setup();
			faux.setResponses([
				json({ candidates: [{ entryIds: [user], content: "偏好中文" }] }),
				json({
					tgaMdEdits: [{ oldText: "", newText: "## 用户\n偏好中文", from: ["c1"] }],
					notes: [{ action: "add", scope: "global", content: "演示记录", from: ["c1"] }],
				}),
				json(empty),
			]);
			const original = atomic.writeAtomically;
			const spy = vi.spyOn(atomic, "writeAtomically").mockImplementationOnce(async (...args) => {
				await original(...args);
				throw new Error("模拟首个文件已写入");
			});
			try {
				await clock.advanceTo(day(13));
				await asleep(server, day(13) + 60000);
			} finally {
				spy.mockRestore();
			}
			const tgaMd = join(dir, "TGA.md");
			expect(await readFile(tgaMd, "utf8")).toContain("偏好中文");
			// 等重试的一分钟里，日常接口往同一个笔记文件加了一条；另一种情况是档案也被手工加了一行。
			await memory.addNote("global", "白天另记的一件事", "n41", writer);
			if (touched === "笔记和档案") await appendFile(tgaMd, "\n手工加的一行\n");
			await clock.advanceTo(day(13) + 60000);
			await asleep(server, day(14));

			const kept = touched === "笔记";
			const first = (await reports(dir)).at(-1);
			expect(first).toMatchObject({ reason: "文件已被更改，需重新判断", notes: { added: 0 } });
			expect(profileChanges(first)).toBe(kept ? 2 : 0);
			let state = await server.harness.snapshot(DreamingDoc, ctx);
			expect(state?.profile?.spans ?? []).toHaveLength(kept ? 1 : 0);
			expect(state?.pending).toBeDefined();
			expect(await server.memory.searchNotes("演示记录", ["global"], 10)).toEqual([]);
			if (!kept) expect(await readFile(tgaMd, "utf8")).toContain("手工加的一行");

			// 第二天重新判断，模型认为不用再改：待办清空，已经保留的来源还在，档案的修改不重复计。
			await clock.advanceTo(day(14));
			await asleep(server, day(15));
			const second = (await reports(dir)).at(-1);
			expect(second).toMatchObject({ status: "completed" });
			expect(profileChanges(second)).toBe(0);
			state = await server.harness.snapshot(DreamingDoc, ctx);
			expect(state?.profile?.spans ?? []).toHaveLength(kept ? 1 : 0);
			expect(state?.pending).toBeUndefined();
			expect(await readFile(tgaMd, "utf8")).toContain("偏好中文");
		},
	);

	it("连续三晚在首个对话中止，未处理对话的范围合并，恢复后每条原话只发一次", async () => {
		const { server, clock, faux, dir } = await setup();
		const other = await newConversation(server);
		for (const n of [13, 14, 15]) {
			faux.setResponses([fauxAssistantMessage(`回答${n}`)]);
			await ask(other, `问题${n}`);
			faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 unauthorized" })]);
			await clock.advanceTo(day(n));
			await asleep(server, day(n + 1));
			const state = await server.harness.snapshot(DreamingDoc, ctx);
			// worker 答完往 Router（#1）写的回报不在范围里（整理只读 worker，规格 3.19）：每晚都停在《日常》，待办是《日常》和 other 两段。
			const pending = state?.pending?.ranges.map((range) => range.conversationId).sort((a, b) => a - b);
			expect(pending).toEqual([server.daily.id, other.id]);
			expect(state?.positions[other.id]).toBe((await entries(other)).at(-1)?.id);
		}
		const seen: string[] = [];
		/** 逐条核对真正发给模型的原文。 */
		const capture: FauxResponseFactory = ({ messages }) => {
			for (const message of JSON.parse(String(messages[1].content)).messages) seen.push(message.text);
			return json({ candidates: [] });
		};
		faux.setResponses([capture, capture]);
		await clock.advanceTo(day(16));
		await asleep(server, day(17));
		expect(seen).toEqual([
			"青禾演示改为20日，用30条订单",
			"订单准备好了",
			"问题13",
			"回答13",
			"问题14",
			"回答14",
			"问题15",
			"回答15",
		]);
		expect((await reports(dir)).at(-1)).toMatchObject({ status: "completed", modelCalls: 2, droppedBatches: 0 });
	});

	it.each(["提取", "整理"])("%s连续三晚遇到服务繁忙，不消耗单项次数，第四晚处理两项", async (stage) => {
		const { server, clock, faux, dir, user } = await setup();
		// 先让两段或两批各有一次内容错误，核对整轮中止既不增加次数也不清零。
		const extract = stage === "提取";
		if (extract) {
			const other = await newConversation(server);
			faux.setResponses([fauxAssistantMessage("第二个回答")]);
			await ask(other, "第二个问题");
		}
		const candidates = Array.from({ length: 4 }, (_, i) => ({ entryIds: [user], content: `演示候选${i}` }));
		faux.setResponses([...(extract ? [] : [json({ candidates })]), json({}), json({}), json({}), json({})]);
		await clock.advanceTo(day(13));
		await asleep(server, day(14));
		/** 核对两项都留在待办，且每一项的累计失败次数未变。 */
		async function checkPending() {
			const pending = (await server.harness.snapshot(DreamingDoc, ctx))?.pending;
			if (extract) expect(pending?.ranges.map((r) => r.attempts)).toEqual([1, 1]);
			else expect(pending?.groups.map((group) => group.map((c) => c.attempts))).toEqual([[1, 1, 1], [1]]);
		}
		await checkPending();
		const ok = json(extract ? { candidates: [] } : empty);
		// 保留 pi 的错误分类和重试次数，只省去重试之间的实际等待。
		const delay = DEFAULT_RETRY_POLICY.baseDelayMs;
		DEFAULT_RETRY_POLICY.baseDelayMs = 0;
		try {
			for (const n of [14, 15, 16]) {
				const busy = fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded" });
				faux.setResponses([busy, busy, busy, busy, ok]);
				await clock.advanceTo(day(n));
				await asleep(server, day(n + 1));
				expect(faux.getPendingResponseCount()).toBe(1);
				expect((await reports(dir)).at(-1)).toMatchObject({
					modelCalls: 4,
					droppedBatches: 0,
					reason: "整理模型暂时不可用",
				});
				await checkPending();
			}
		} finally {
			DEFAULT_RETRY_POLICY.baseDelayMs = delay;
		}
		faux.setResponses([ok, ok]);
		await clock.advanceTo(day(17));
		await asleep(server, day(18));
		expect((await reports(dir)).at(-1)).toMatchObject({
			status: "completed",
			modelCalls: 2,
			failedBatches: 0,
			droppedBatches: 0,
		});
		expect((await server.harness.snapshot(DreamingDoc, ctx))?.pending).toBeUndefined();
	});

	it("准备写笔记失败仍处理后续批次，累计三次放弃该批，简报记用量，原话和文件不变", async () => {
		const { server, dir, clock, faux, user, logs, memory } = await setup();
		const path = join(dir, "memory", "global.md");
		const before = await entries(server.daily);
		const candidates = Array.from({ length: 4 }, (_, i) => ({ entryIds: [user], content: `示例候选${i}` }));
		// 文件一开始就读不了时，整理在读相关笔记时就停下（见下一条）。要走到准备写入才失败，得让它在模型判断期间坏掉：
		// 给出方案的那一刻写坏，下一次读相关笔记之前（下一批、第二天）当作已经修好。
		const similar = memory.similarNotes.bind(memory);
		vi.spyOn(memory, "similarNotes").mockImplementation(async (...args) => {
			await rm(path, { force: true });
			return similar(...args);
		});
		const add = async () => {
			await writeFile(path, new Uint8Array([255]));
			return json({ ...empty, notes: [{ action: "add", scope: "global", from: ["c1"], content: "不能写入" }] });
		};
		faux.setResponses([json({ candidates }), add, json(empty), add, add]);
		for (const n of [13, 14, 15, 16]) {
			await clock.advanceTo(day(n));
			await asleep(server, day(n + 1));
		}
		expect(await reports(dir)).toMatchObject([
			{ status: "partial", modelCalls: 3, failedBatches: 1, droppedBatches: 0, reason: "准备写入记忆失败" },
			{ status: "failed", modelCalls: 1, droppedBatches: 0 },
			{ status: "failed", modelCalls: 1, failedBatches: 1, droppedBatches: 1 },
			{ status: "idle", modelCalls: 0 },
		]);
		expect(logs.join(" ")).toContain("ERR_ENCODING_INVALID_ENCODED_DATA");
		expect(JSON.stringify(await reports(dir))).not.toContain("ERR_ENCODING");
		expect((await server.harness.snapshot(DreamingDoc, ctx))?.pending).toBeUndefined();
		expect(await entries(server.daily)).toEqual(before);
		expect(await readFile(path)).toEqual(Buffer.from([255]));
	});

	it("相关笔记一开始就读不了：不请求方案，保留待办，不累计失败；修好以后次日补做", async () => {
		const { server, dir, clock, faux, user, logs } = await setup();
		const path = join(dir, "memory", "global.md");
		await writeFile(path, new Uint8Array([255]));
		const candidates = [{ entryIds: [user], content: "青禾演示改为20日" }];
		faux.setResponses([json({ candidates })]);
		// 连着四天都读不了：超过单项失败三次就放弃的次数，待办仍然留着。
		for (const n of [13, 14, 15, 16]) {
			await clock.advanceTo(day(n));
			await asleep(server, day(n + 1));
		}
		expect(await reports(dir)).toMatchObject(
			[1, 0, 0, 0].map((modelCalls) => ({
				status: "failed",
				modelCalls,
				droppedBatches: 0,
				reason: "读取档案或相关笔记失败",
			})),
		);
		expect(logs.join(" ")).toContain("ERR_ENCODING_INVALID_ENCODED_DATA");
		expect((await server.harness.snapshot(DreamingDoc, ctx))?.pending).toBeDefined();
		expect(await readFile(path)).toEqual(Buffer.from([255]));

		await rm(path);
		faux.setResponses([
			json({ ...empty, notes: [{ action: "add", scope: "global", from: ["c1"], content: "青禾演示改为20日" }] }),
		]);
		await clock.advanceTo(day(17));
		await asleep(server, day(18));
		expect((await reports(dir)).at(-1)).toMatchObject({ status: "completed", modelCalls: 1, droppedBatches: 0 });
		expect((await server.harness.snapshot(DreamingDoc, ctx))?.pending).toBeUndefined();
		expect(await server.memory.searchNotes("青禾演示", ["global"], 10)).toMatchObject([{ id: "d1" }]);
	});

	it("原话一段连续三次校验失败只丢该段，新增消息独立处理，支持两阶段的完整 JSON 围栏", async () => {
		const { server, dir, clock, faux } = await setup();
		for (const n of [13, 14]) {
			faux.setResponses([json({}), json({})]);
			await clock.advanceTo(day(n));
			await asleep(server, day(n + 1));
		}
		faux.setResponses([fauxAssistantMessage("明白")]);
		await ask(server.daily, "演示用蓝色");
		const [, next] = await userEntryIds(server.daily);
		const proposals = { candidates: [{ entryIds: [next], content: "演示用蓝色" }] };
		faux.setResponses([
			json({}),
			json({}),
			fauxAssistantMessage(` \`\`\`JSON\r\n${JSON.stringify(proposals)}\r\n\`\`\` `),
			fauxAssistantMessage(`\`\`\`\n${JSON.stringify(empty)}\n\`\`\``),
		]);
		await clock.advanceTo(day(15));
		await asleep(server, day(16));
		expect((await reports(dir)).at(-1)).toMatchObject({
			status: "partial",
			modelCalls: 4,
			candidates: 1,
			droppedBatches: 1,
		});
		expect((await server.harness.snapshot(DreamingDoc, ctx))?.pending).toBeUndefined();
	});

	it("已有写入清单时只快速重试三次，次日从清单恢复，不重新请求模型", async () => {
		const { server, dir, clock, faux, user } = await setup();
		faux.setResponses([
			json({ candidates: [{ entryIds: [user], content: "演示" }] }),
			json({ ...empty, notes: [{ action: "add", scope: "global", from: ["c1"], content: "演示" }] }),
		]);
		const spy = vi.spyOn(atomic, "writeAtomically").mockRejectedValue(new Error("模拟文件不可写"));
		try {
			for (const n of [0, 1, 2, 3]) {
				await clock.advanceTo(day(13) + n * 60_000);
				await asleep(server, n === 3 ? day(14) : day(13) + (n + 1) * 60_000);
			}
			expect(spy).toHaveBeenCalledTimes(4);
		} finally {
			spy.mockRestore();
		}
		await clock.advanceTo(day(14));
		await asleep(server, day(15));
		expect(await reports(dir)).toMatchObject([{ status: "completed", modelCalls: 2, notes: { added: 1 } }]);
	});

	it("同一轮的两份清单分别重试，第一份用两次，第二份仍有三次", async () => {
		const { server, clock, faux, dir, user } = await setup();
		const candidates = Array.from({ length: 4 }, (_, i) => ({ entryIds: [user], content: `演示任务${i}` }));
		/** 两批各写一条，重试时不再生成方案。 */
		const add: FauxResponseFactory = ({ messages }) => {
			const [item] = JSON.parse(String(messages[1].content)).candidates;
			return json({ ...empty, notes: [{ action: "add", scope: "global", from: [item.id], content: item.content }] });
		};
		faux.setResponses([json({ candidates }), add, add]);
		const original = atomic.writeAtomically;
		let attempts = 0;
		const spy = vi.spyOn(atomic, "writeAtomically").mockImplementation(async (...args) => {
			attempts++;
			if (attempts !== 3 && attempts !== 7) throw new Error("模拟写入失败");
			await original(...args);
		});
		try {
			for (const minute of [0, 1, 2, 3, 4, 5]) {
				await clock.advanceTo(day(13) + minute * 60_000);
				await asleep(server, minute === 5 ? day(14) : day(13) + (minute + 1) * 60_000);
			}
			expect(attempts).toBe(7);
		} finally {
			spy.mockRestore();
		}
		expect(await reports(dir)).toMatchObject([{ status: "completed", modelCalls: 3, notes: { added: 2 } }]);
		expect(await server.memory.searchNotes("演示任务", ["global"], 10)).toHaveLength(2);
	});

	it("全局与独享同时互换，合并两个手写来源后再拆分，写后编号、来源和索引均可重读", async () => {
		const { server, dir, clock, user, answer, writer, memory, faux } = await setup();
		const id = server.daily.id;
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
		const before = await entries(server.daily);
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
		expect(await entries(server.daily)).toEqual(before);
		expect(await readFile(tga, "utf8")).toBe("\uFEFF## 用户\r\n偏好中文\r\n偏好简短回答\r\n## TGA\r\n保留身份\r\n");
		if (process.platform !== "win32") expect((await stat(tga)).mode & 0o777).toBe(0o640);
		const global = await readFile(source, "utf8");
		expect(global).toContain("其他说明");
		expect(global).not.toMatch(/18日|偏好简短回答|n21/);
		const local = await memory.searchNotes("青禾演示", [server.daily.id], 10);
		expect(local).toHaveLength(2);
		expect(local.find((n) => n.id === "n21")?.content).toBe("青禾演示日期为20日");
		const order = local.find((n) => n.id !== "n21")!;
		expect(order.sources.map((s) => (s.kind === "手写" ? 0 : s.entryId))).toEqual([user, answer]);
		const state = await server.harness.snapshot(DreamingDoc, ctx);
		expect(state?.profile?.spans[0].sources).toContainEqual({ kind: "手写", id: hand.id });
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
		expect(await next.server.memory.searchNotes("青禾演示", [server.daily.id], 10)).toContainEqual(order);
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
		await ask(server.daily, "演示时间定在上午");
		const [, second] = await userEntryIds(server.daily);
		faux.setResponses([save, json({ candidates: [{ entryIds: [second], content: "演示时间" }] }), save]);
		await clock.advanceTo(day(14));
		await asleep(server, day(15));
		expect((await reports(dir))[1]).toMatchObject({ status: "completed", notes: { added: 2 } });
		const notes = await server.memory.searchNotes("演示", ["global"], 10);
		expect(new Set(notes.map((note) => note.id))).toEqual(new Set(["d1", "d2"]));
	});

	it("日常工具能改删整理笔记，重启后不会复用删掉的短编号", async () => {
		const { dir, clock, server, client, faux, user, writer } = await setup();
		const add = json({ ...empty, notes: [{ action: "add", scope: "global", content: "演示要求", from: ["c1"] }] });
		faux.setResponses([json({ candidates: [{ entryIds: [user], content: "演示要求" }] }), add]);
		await clock.advanceTo(day(13));
		await asleep(server, day(14));
		await server.memory.editNote("d1", "演示要求已改", writer);
		expect((await server.memory.deleteNote("d1")).content).toBe("演示要求已改");
		await client.close();
		await server.close();
		const next = await start(dir, {}, undefined, clock.options);
		next.faux.setResponses([fauxAssistantMessage("知道了")]);
		await ask(next.server.daily, "新的演示要求");
		const [, entry] = await userEntryIds(next.server.daily);
		next.faux.setResponses([json({ candidates: [{ entryIds: [entry], content: "演示要求" }] }), add]);
		await clock.advanceTo(day(14));
		await asleep(next.server, day(15));
		expect(await next.server.memory.searchNotes("演示要求", ["global"], 10)).toMatchObject([{ id: "d2" }]);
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
			await setDreamModel(
				server.harness,
				server.dreaming,
				{ provider: "faux", modelId: "faux-1" },
				clock.options.now,
			);
			await memory.editNote("n13", "青禾演示修改后", writer);
			await ask(server.daily, "本轮之后");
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
		expect(await memory.searchNotes("青禾演示封面", [server.daily.id], 1)).toMatchObject([{ id: "n14" }]);
		expect(await memory.attachedNotes(other.id, ids)).toEqual([]);
	});

	it("次晚只改档案中间一段，左右保留原话来源，重复依据只留一份", async () => {
		const { dir, clock, server, faux, user } = await setup();
		const path = join(dir, "TGA.md");
		faux.setResponses([
			json({ candidates: [{ content: "中文，简明，先给结论", entryIds: [user] }] }),
			json({ ...empty, tgaMdEdits: [{ oldText: "", newText: "## 用户\n中文，简明，先给结论", from: ["c1"] }] }),
		]);
		await clock.advanceTo(day(13));
		await asleep(server, day(14));
		faux.setResponses([fauxAssistantMessage("好的")]);
		await ask(server.daily, "简明改成详细");
		const [, next] = await userEntryIds(server.daily);
		faux.setResponses([
			json({ candidates: [{ content: "详细", entryIds: [next] }] }),
			json({
				...empty,
				tgaMdEdits: [
					{ oldText: "简明", newText: "详细说明", from: ["c1"] },
					{ oldText: "先给", newText: "先说", from: ["c1"] },
				],
			}),
		]);
		await clock.advanceTo(day(14));
		await asleep(server, day(15));
		const text = await readFile(path, "utf8");
		const spans = (await server.harness.snapshot(DreamingDoc, ctx))!.profile!.spans;
		const parts = spans.toSorted((a, b) => a.start - b.start);
		expect(parts.map((p) => text.slice(p.start, p.end))).toEqual([
			"## 用户\n中文，",
			"详细说明",
			"，",
			"先说",
			"结论\n",
		]);
		expect(parts.map((p) => p.sources.length)).toEqual([1, 2, 1, 2, 1]);
		faux.setResponses([fauxAssistantMessage("明白")]);
		await ask(server.daily, "先说结论即可");
		const [, , last] = await userEntryIds(server.daily);
		faux.setResponses([
			json({ candidates: [{ content: "先说结论即可", entryIds: [last] }] }),
			json({ ...empty, tgaMdEdits: [{ oldText: "详细说明，先说", newText: "先说", from: ["c1"] }] }),
		]);
		await clock.advanceTo(day(15));
		await asleep(server, day(16));
		const final = (await server.harness.snapshot(DreamingDoc, ctx))!.profile!.spans;
		expect(final.find((p) => p.sources.length > 1)?.sources.map((s) => (s.kind === "手写" ? 0 : s.entryId))).toEqual([
			user,
			next,
			last,
		]);
	});

	it.each(["前", "后", "之间"])("在旧行%s插入偏好，白天再改档案，下次整理仍能分别追溯整行", async (direction) => {
		const { dir, clock, server, faux, user } = await setup();
		const path = join(dir, "TGA.md");
		/** 按当天的新原话提交一次精确替换。 */
		async function change(n: number, entry: number, oldText: string, newText: string) {
			faux.setResponses([
				json({ candidates: [{ content: "偏好", entryIds: [entry] }] }),
				json({ ...empty, tgaMdEdits: [{ oldText, newText, from: ["c1"] }] }),
			]);
			await clock.advanceTo(day(n));
			await asleep(server, day(n + 1));
		}
		/** 连行首的列表符号和行尾的换行符一起核对。 */
		async function check(line: string, id: number) {
			const text = await readFile(path, "utf8");
			const start = text.indexOf(`${line}\n`);
			expect(start).toBeGreaterThan(0);
			const spans = (await server.harness.snapshot(DreamingDoc, ctx))!.profile!.spans;
			const hits = spans.filter((s) => s.start < start + line.length + 1 && s.end > start);
			expect(hits).toHaveLength(1);
			expect(hits[0].start).toBeLessThanOrEqual(start);
			expect(hits[0].end).toBeGreaterThanOrEqual(start + line.length + 1);
			expect(hits[0].sources).toMatchObject([{ entryId: id }]);
		}
		const a = "- 偏好中文",
			b = "- 先给结论";
		await change(13, user, "", `## 用户\n${a}\n- 喜欢简短`);
		faux.setResponses([fauxAssistantMessage("好的")]);
		await ask(server.daily, "今后先给结论");
		const [, second] = await userEntryIds(server.daily);
		const tail = direction === "之间" ? "\n- 喜欢简短" : "";
		await change(14, second, a + tail, direction === "前" ? `${b}\n${a}` : `${a}\n${b}${tail}`);
		await check("- 喜欢简短", user);
		await check(a, user);
		await check(b, second);
		faux.setResponses([
			calls(["edit_tga_md", { edits: [{ oldText: "## 用户", newText: "## 用户\n- 使用公制" }] }]),
			fauxAssistantMessage("已更新"),
		]);
		await ask(server.daily, "增加公制，移除简短要求");
		const [, , third] = await userEntryIds(server.daily);
		expect(await readFile(path, "utf8")).toContain("使用公制");
		await change(15, third, "- 喜欢简短\n", "");
		await check(a, user);
		await check(b, second);
		expect(JSON.stringify((await server.harness.snapshot(DreamingDoc, ctx))!.profile)).not.toContain("公制");
		// 手工复制后两处相同，不能把一处来源猜给两行。
		await appendFile(path, `${a}\n`);
		faux.setResponses([fauxAssistantMessage("收到")]);
		await ask(server.daily, "用米表示长度");
		await change(16, (await userEntryIds(server.daily))[3], "使用公制", "长度用米");
		await check(b, second);
		const spans = (await server.harness.snapshot(DreamingDoc, ctx))!.profile!.spans;
		const text = await readFile(path, "utf8");
		expect(spans.some((s) => text.slice(s.start, s.end).includes(a))).toBe(false);
	});

	it("带下一行定位删除整行，单行改写保留本行依据，来源边界不拆开表情", async () => {
		const { dir, clock, server, faux, user } = await setup();
		/** 每晚用当日的条目作为本次精确替换的依据。 */
		async function change(n: number, entry: number, edits: { oldText: string; newText: string }[]) {
			faux.setResponses([
				json({ candidates: [{ content: "回答偏好", entryIds: [entry] }] }),
				json({ ...empty, tgaMdEdits: edits.map((edit) => ({ ...edit, from: ["c1"] })) }),
			]);
			await clock.advanceTo(day(n));
			await asleep(server, day(n + 1));
		}
		await change(13, user, [{ oldText: "", newText: "## 用户\n- 喜欢简短\n- 😀中文" }]);
		faux.setResponses([fauxAssistantMessage("记下了")]);
		await ask(server.daily, "临时偏好");
		const [, temporary] = await userEntryIds(server.daily);
		const old = "- 是\n- 喜欢简短";
		await change(14, temporary, [{ oldText: "- 喜欢简短", newText: old }]);
		faux.setResponses([fauxAssistantMessage("已修改")]);
		await ask(server.daily, "撤销临时偏好并修改用语");
		const [, , updated] = await userEntryIds(server.daily);
		await change(15, updated, [
			{ oldText: old, newText: "- 喜欢简短" },
			{ oldText: "- 😀中文", newText: "- 😃英文" },
		]);
		const text = await readFile(join(dir, "TGA.md"), "utf8");
		expect(text).toBe("## 用户\n- 喜欢简短\n- 😃英文\n");
		const spans = (await server.harness.snapshot(DreamingDoc, ctx))!.profile!.spans;
		const parts = spans
			.toSorted((a, b) => a.start - b.start)
			.map((span) => [
				text.slice(span.start, span.end),
				span.sources.map((source) => (source.kind === "手写" ? 0 : source.entryId)),
			]);
		expect(parts).toEqual([
			["## 用户\n", [user]],
			["- 喜欢简短\n", [user]],
			["- 😃英文", [user, updated]],
			["\n", [user]],
		]);

		// 两个表情的第一个 UTF-16 码元相同。带着换行定位时也必须在两个完整码点之间切开。
		faux.setResponses([fauxAssistantMessage("已更新")]);
		await ask(server.daily, "再加一个表情");
		const extra = (await userEntryIds(server.daily)).at(-1)!;
		await change(16, extra, [{ oldText: "- 😃英文\n", newText: "- 😀😃英文\n" }]);
		const after = await readFile(join(dir, "TGA.md"), "utf8");
		const next = (await server.harness.snapshot(DreamingDoc, ctx))!.profile!.spans;
		const added = next.find((span) => span.sources.some((s) => s.kind !== "手写" && s.entryId === extra))!;
		expect(after.slice(added.start, added.end)).toBe("😀");
	});

	it("档案不是合法 UTF-8 时本轮记失败，次日修好后补提取，原文不丢", async () => {
		const { dir, clock, server, faux } = await setup();
		const path = join(dir, "TGA.md");
		await writeFile(path, new Uint8Array([255]));
		await clock.advanceTo(day(13));
		await asleep(server, day(14));
		// 读不了档案，这一轮一段都没读：待办里只有《日常》那段（Router 的回报记号不在范围里，整理只读 worker）。
		const pending = (await server.harness.snapshot(DreamingDoc, ctx))?.pending?.ranges;
		expect(pending?.map((range) => range.conversationId)).toEqual([server.daily.id]);
		await writeFile(path, "## 用户\n");
		faux.setResponses([json({ candidates: [] })]);
		await clock.advanceTo(day(14));
		await asleep(server, day(15));
		expect(await reports(dir)).toMatchObject([
			{ status: "failed", modelCalls: 0, failedBatches: 1 },
			{ status: "completed", messages: 2, modelCalls: 1 },
		]);
	});

	it("候选记着来自 Router 的哪一句，第二阶段失败留到次日时也还在（规格 3.19）", async () => {
		const { dir, clock, server, faux } = await setup();
		const worker = await newConversation(server);
		const content = dispatchContent(
			[{ entryId: 5140, content: "下周三去成都出差" }],
			{},
			{ id: worker.id, title: "" },
		);
		faux.setResponses([fauxAssistantMessage("收到")]);
		const submission = await worker.submit({ type: "input", requestId: "dispatch:1", content }, ctx);
		expect((await submission.wait(ctx)).status).toBe("done");
		await worker.waitForIdle(ctx);
		const [dispatched] = await userEntryIds(worker);
		const path = join(dir, "TGA.md");
		faux.setResponses([
			json({ candidates: [] }),
			async () => {
				await writeFile(path, new Uint8Array([255]));
				return json({ candidates: [{ content: "下周三去成都出差", entryIds: [dispatched] }] });
			},
		]);
		await clock.advanceTo(day(13));
		await asleep(server, day(14));
		const groups = (await server.harness.snapshot(DreamingDoc, ctx))?.pending?.groups;
		expect(groups?.flat().map((candidate) => [candidate.conversationId, candidate.origins])).toEqual([
			[worker.id, [5140]],
		]);
	});

	it("第二阶段读档案失败，次日只重做候选，无需重新提取", async () => {
		const { dir, clock, server, faux, user } = await setup();
		const path = join(dir, "TGA.md");
		faux.setResponses([
			async () => {
				await writeFile(path, new Uint8Array([255]));
				return json({ candidates: [{ content: "演示改期", entryIds: [user] }] });
			},
		]);
		await clock.advanceTo(day(13));
		await asleep(server, day(14));
		expect((await server.harness.snapshot(DreamingDoc, ctx))?.pending?.groups).toHaveLength(1);
		await writeFile(path, "## 用户\n");
		faux.setResponses([json(empty)]);
		await clock.advanceTo(day(14));
		await asleep(server, day(15));
		expect(await reports(dir)).toMatchObject([
			{ status: "failed", modelCalls: 1, failedBatches: 1 },
			{ status: "completed", messages: 0, modelCalls: 1 },
		]);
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

it("厂商直接抛异常也计一次请求，用量标为不全，原因不含原始报错", async () => {
	const { models } = fauxModels();
	vi.spyOn(models, "completeSimple").mockRejectedValueOnce(new Error("虚构的私密报错"));
	const usage: Parameters<typeof countUsage>[1] = [];
	const result = await requestJson(
		{
			models,
			model: models.getModel("faux", "faux-1")!,
			usage,
			now: Date.now,
			instructions: "整理",
			content: "{}",
			correction: "",
			output: 50,
			validate: String,
		},
		ctx,
	);
	expect(result.kind).toBe("stop");
	expect(JSON.stringify(result)).not.toContain("私密");
	const sum = totals();
	countUsage(sum, usage);
	expect(sum).toMatchObject({ modelCalls: 1, incompleteUsage: true, estimatedCostUsd: null });
});
