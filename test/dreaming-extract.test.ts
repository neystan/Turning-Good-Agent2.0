// 用真实的临时 tga.db 检查发给假模型的请求，以及提取后留下的状态。
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxText,
	fauxThinking,
	fauxToolCall,
	type Message,
} from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { budget, CORRECTION, chunks, INSTRUCTIONS } from "../src/server/dreaming/input.ts";
import type { Original } from "../src/server/dreaming/source.ts";
import { DreamingDoc, setDreamModel } from "../src/server/dreaming/task.ts";
import { dispatchContent } from "../src/server/router/dispatch.ts";
import { anchorTask } from "../src/server/subagent/child.ts";
import { extractForTest } from "./fixtures/dreaming.ts";
import {
	ask,
	calls,
	entries,
	newConversation,
	start as startServer,
	tempDataDir,
	userEntryIds,
} from "./fixtures/memory-server.ts";

/** 每次检查都重新读取主对话的截止点。 */
async function start(dir: string, options?: Parameters<typeof startServer>[1]) {
	const { server, faux, models } = await startServer(dir, options);
	return { server, faux, extract: () => extractForTest(server, dir, models) };
}

const dream = { provider: "faux", modelId: "faux-2" };
const empty = fauxAssistantMessage('{"candidates":[]}');

/** 从假厂商收到的请求里取出原话，记录系统提示、工具和实际选用的模型。 */
function capture() {
	const sent: { model: string; prompt: Message; tgaMd: string; messages: Original[]; count: number }[] = [];
	const respond: FauxResponseFactory = (context, _options, _state, model) => {
		const [prompt, input] = context.messages;
		const data = JSON.parse(String(input.content));
		sent.push({ model: model.id, prompt, ...data, count: context.messages.length });
		return empty;
	};
	return { sent, respond };
}

/** 构造带来源的候选，编号取自测试实际写下的条目。 */
function proposal(entryId: number, content = "演示改到周五") {
	return fauxAssistantMessage(JSON.stringify({ candidates: [{ content, entryIds: [entryId] }] }));
}

describe("记忆整理只读新增原话", () => {
	it("先固定所有对话截止点。提取中前台可用，下一次才看到后来消息，跳过子对话和图片", async () => {
		const { server, faux, extract } = await start(await tempDataDir());
		const { harness, root, daily } = server;
		await setDreamModel(harness, server.dreaming, dream, Date.now);
		const other = await newConversation(server);
		const image = await newConversation(server);
		await harness.commit(async (tx) => {
			const owner = await tx.createTask(anchorTask, null, {
				conversationId: root.id,
				ownership: { kind: "conversation" },
				background: true,
			});
			const child = await tx.createConversation({ ownership: { kind: "task", taskId: owner } });
			await tx.appendEntry(child.id, {
				kind: "pi.user",
				model: [{ role: "user", content: "子任务内部材料", timestamp: Date.now() }],
			});
			await tx.appendEntry(image.id, {
				kind: "pi.user",
				model: [
					{
						role: "user",
						content: [{ type: "image", data: "YQ==", mimeType: "image/png" }],
						timestamp: Date.now(),
					},
				],
			});
		}, ctx);
		faux.setResponses([fauxAssistantMessage("甲回答"), fauxAssistantMessage("乙回答")]);
		await ask(daily, "甲问题");
		await ask(other, "乙问题");
		const { sent, respond } = capture();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		faux.setResponses([
			async (context, options, state, model) => {
				respond(context, options, state, model);
				started.resolve();
				await release.promise;
				return proposal(sent[0].messages[0].entryId);
			},
			fauxAssistantMessage("新回答"),
			(context, options, state, model) => {
				respond(context, options, state, model);
				return proposal(sent[1].messages[0].entryId);
			},
		]);
		const pending = extract();
		await started.promise;
		try {
			await ask(sent[0].messages[0].text === "甲问题" ? other : daily, "新问题");
		} finally {
			release.resolve();
		}
		const result = await pending;
		expect(result.completed).toHaveLength(3);
		expect(result.candidates.map((c) => c.id)).toEqual(["c1", "c2"]);
		expect(new Set(result.candidates.map((c) => c.conversationId))).toEqual(new Set([daily.id, other.id]));
		expect(sent.map((s) => s.messages.map((m) => m.text))).toEqual(
			expect.arrayContaining([
				["甲问题", "甲回答"],
				["乙问题", "乙回答"],
			]),
		);
		faux.setResponses([respond, respond]);
		await extract();
		expect(sent.slice(2).flatMap((s) => s.messages.map((m) => m.text))).toContain("新问题");
	});
	it("未启用、没有增量时不调用模型。启用前的历史不发，提取不消耗正式进度", async () => {
		const dir = await tempDataDir();
		const { server, faux, extract } = await start(dir);
		const { harness, daily } = server;
		faux.setResponses([fauxAssistantMessage("旧回答")]);
		await ask(daily, "旧问题");
		expect((await extract()).usage).toEqual([]);
		await setDreamModel(harness, server.dreaming, dream, Date.now);
		const state = await harness.snapshot(DreamingDoc, ctx);
		expect((await extract()).usage).toEqual([]);
		const tgaMd = "## 用户\n用中文回答。\n";
		await writeFile(join(dir, "TGA.md"), tgaMd);
		const file = join(dir, "memory", "global.md");
		const note = "# 全局笔记\n\n- 蓝色钥匙扣\n";
		await writeFile(file, note);
		faux.setResponses([
			async () => {
				await daily.submit(
					{ type: "input", content: "不收这条排队通知", requestId: "relay-answer:queued", whenBusy: "steer" },
					ctx,
				);
				return fauxAssistantMessage(
					[
						fauxThinking("内部推理"),
						fauxText("我查一下"),
						fauxToolCall("recall", { action: "search_notes", query: "钥匙扣" }),
					],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("合并汇报"),
		]);
		await ask(daily, "后台命令完成。演示改到周五");
		const before = await entries(daily);
		const [, source, queued] = await userEntryIds(daily);
		expect(queued).toBeGreaterThan(source);
		const { sent, respond } = capture();
		faux.setResponses([
			(context, options, status, model) => {
				respond(context, options, status, model);
				return proposal(source);
			},
		]);
		const result = await extract();
		expect(result.candidates).toEqual([
			{ id: "c1", conversationId: daily.id, content: "演示改到周五", entryIds: [source] },
		]);
		expect(result.completed).toEqual([
			{ conversationId: daily.id, after: state?.positions[daily.id], through: before.at(-1)?.id },
		]);
		expect(result.usage).toHaveLength(1);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({
			model: "faux-2",
			tgaMd,
			count: 2,
			prompt: { role: "system", content: INSTRUCTIONS },
		});
		expect(sent[0].prompt).not.toHaveProperty("toolsAdded");
		expect(INSTRUCTIONS).toContain("不应作为用户事实发生变化的依据，除非用户明确确认");
		expect(sent[0].messages.map((m) => [m.role, m.text])).toEqual([
			["user", "后台命令完成。演示改到周五"],
			["assistant", "我查一下"],
			["assistant", "合并汇报"],
		]);
		expect(sent[0].messages[0]).toMatchObject({
			entryId: source,
			time: expect.stringMatching(/\d{4}-\d\d-\d\d.*\d\d:\d\d/),
		});
		expect(await harness.snapshot(DreamingDoc, ctx)).toEqual(state);
		expect(await entries(daily)).toEqual(before);
		expect(await readFile(file, "utf8")).toBe(note);
		expect(await readFile(join(dir, "TGA.md"), "utf8")).toBe(tgaMd);
	});

	it("新对话从头读。四种自动输入全排除，只剩模型的文字汇报也提取", async () => {
		const { server, faux, extract } = await start(await tempDataDir());
		await setDreamModel(server.harness, server.dreaming, dream, Date.now);
		const other = await newConversation(server);
		const replies = ["提醒已送达", "后台工作完成", "子任务结论", "超时汇报"];
		faux.setResponses(replies.map((reply) => fauxAssistantMessage(reply)));
		for (const requestId of ["schedule:1", "bg-command:1", "relay-answer:1", "relay:1"]) {
			const submission = await other.submit(
				{ type: "input", requestId, content: "后台命令完成。演示改到周五" },
				ctx,
			);
			expect((await submission.wait(ctx)).status).toBe("done");
			await other.waitForIdle(ctx);
		}
		const { sent, respond } = capture();
		faux.setResponses([respond]);
		const result = await extract();
		expect(result.completed).toEqual([
			{ conversationId: other.id, after: 0, through: (await entries(other)).at(-1)?.id },
		]);
		expect(result.candidates).toEqual([]);
		expect(sent).toHaveLength(1);
		expect(sent[0].messages.map((message) => message.text)).toEqual(replies);
	});

	it("Router（#1）里的话不读；Router 派来的消息只取开发者的原话，备注和提示不发给模型", async () => {
		const { server, faux, extract } = await start(await tempDataDir());
		const { harness, root } = server;
		await setDreamModel(harness, server.dreaming, dream, Date.now);
		const worker = await newConversation(server);
		faux.setResponses([fauxAssistantMessage("Router 的回话"), fauxAssistantMessage("吉他课一节 200 元")]);
		await ask(root, "Router 里说的话");
		const [origin] = await userEntryIds(root);
		const content = dispatchContent(
			[{ entryId: origin, content: "帮我查吉他课的价格" }],
			{ scope: "只管查价格", background: "接着学吉他的事" },
			{ id: worker.id, title: "吉他" },
		);
		const submission = await worker.submit({ type: "input", requestId: "dispatch:9", content }, ctx);
		expect((await submission.wait(ctx)).status).toBe("done");
		await worker.waitForIdle(ctx);
		const { sent, respond } = capture();
		faux.setResponses([respond]);
		const result = await extract();
		expect(result.completed.map((range) => range.conversationId)).toEqual([worker.id]);
		expect(sent).toHaveLength(1);
		expect(sent[0].messages.map((m) => [m.role, m.text])).toEqual([
			["user", "帮我查吉他课的价格"],
			["assistant", "吉他课一节 200 元"],
		]);
	});

	it("同一句话派给两个 worker：两边的候选都记着来自 Router 的哪一句；直接说的、只引用回答的候选没有（C-2 的 6.3）", async () => {
		const { server, faux, extract } = await start(await tempDataDir());
		await setDreamModel(server.harness, server.dreaming, dream, Date.now);
		const a = await newConversation(server);
		const b = await newConversation(server);
		for (const worker of [a, b]) {
			const content = dispatchContent(
				[{ entryId: 5140, content: "下周三去成都出差" }],
				{},
				{ id: worker.id, title: "" },
			);
			faux.setResponses([fauxAssistantMessage("收到")]);
			const submission = await worker.submit({ type: "input", requestId: `dispatch:${worker.id}`, content }, ctx);
			expect((await submission.wait(ctx)).status).toBe("done");
			await worker.waitForIdle(ctx);
		}
		faux.setResponses([fauxAssistantMessage("好")]);
		await ask(b, "我直接说的");
		const [aUser] = await userEntryIds(a);
		const [bUser, bDirect] = await userEntryIds(b);
		const bAnswer = (await entries(b)).find((entry) => entry.kind === "pi.assistant")!.id;
		faux.setResponses([
			fauxAssistantMessage(JSON.stringify({ candidates: [{ content: "下周三去成都", entryIds: [aUser] }] })),
			fauxAssistantMessage(
				JSON.stringify({
					candidates: [
						{ content: "周三去成都", entryIds: [bUser, bAnswer] },
						{ content: "直接说的事", entryIds: [bDirect] },
						{ content: "回答里的事", entryIds: [bAnswer] },
					],
				}),
			),
		]);
		const result = await extract();
		expect(result.candidates).toEqual([
			{ id: "c1", conversationId: a.id, content: "下周三去成都", entryIds: [aUser], origins: [5140] },
			{ id: "c2", conversationId: b.id, content: "周三去成都", entryIds: [bUser, bAnswer], origins: [5140] },
			{ id: "c3", conversationId: b.id, content: "直接说的事", entryIds: [bDirect] },
			{ id: "c4", conversationId: b.id, content: "回答里的事", entryIds: [bAnswer] },
		]);
		expect(result.candidates[2]).not.toHaveProperty("origins");
		expect(result.candidates[3]).not.toHaveProperty("origins");
	});

	it("压缩后仍按原编号还原所有片段，不读摘要或工具结果", async () => {
		const { server, faux, extract } = await start(await tempDataDir(), { contextWindow: 30_000 });
		await setDreamModel(server.harness, server.dreaming, dream, Date.now);
		const { daily } = server;
		const answer: FauxResponseFactory = ({ messages }) => {
			const first = messages[0];
			return fauxAssistantMessage(
				first?.role === "system" && String(first.content).startsWith("You are a context summarization assistant")
					? "压缩摘要"
					: "收到",
			);
		};
		faux.setResponses(Array(20).fill(answer));
		const texts: string[] = [];
		for (let n = 0; n < 6; n++) {
			if ((await entries(daily)).some((e) => e.kind === "pi.compaction")) break;
			const text = `第${n}条${"这是一条很长的消息。".repeat(4200)}`;
			texts.push(text);
			await ask(daily, text);
		}
		expect((await entries(daily)).some((e) => e.kind === "pi.compaction")).toBe(true);
		const { sent, respond } = capture();
		faux.setResponses(Array(60).fill(respond));
		const result = await extract();
		expect(result.failures).toEqual([]);
		expect(sent.length).toBeGreaterThan(1);
		const all = sent.flatMap((s) => s.messages);
		const ids = await userEntryIds(daily);
		expect(
			ids.map((id) =>
				all
					.filter((m) => m.entryId === id)
					.map((m) => m.text)
					.join(""),
			),
		).toEqual(texts);
		expect(all.filter((m) => m.role === "assistant").map((m) => m.text)).toEqual(texts.map(() => "收到"));
	});
});

describe("候选的校验、分段和错误", () => {
	it("短暂错误由 pi 重试。单条被拆开后一半失败，另一半不提交。背景已超窗时不发请求", async () => {
		const dir = await tempDataDir();
		const { server, faux, extract } = await start(dir);
		const { daily, harness } = server;
		await setDreamModel(harness, server.dreaming, dream, Date.now);
		faux.setResponses([fauxAssistantMessage("已汇报完成")]);
		const submission = await daily.submit({ type: "input", content: "通知", requestId: "schedule:5" }, ctx);
		await submission.wait(ctx);
		await daily.waitForIdle(ctx);
		const id = (await entries(daily)).find((entry) => entry.kind === "pi.assistant")!.id;
		faux.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 service unavailable" }),
			proposal(id),
		]);
		const ok = await extract();
		expect(ok.usage).toHaveLength(2);
		expect(ok.candidates).toHaveLength(1);
		const long = fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: "maximum context length is 8192 tokens",
		});
		faux.setResponses([long, proposal(id), long]);
		const failed = await extract();
		expect(failed.usage).toHaveLength(3);
		expect(failed.candidates).toEqual([]);
		expect(failed.completed).toEqual([]);
		expect(failed.failures).toHaveLength(1);
		await writeFile(join(dir, "TGA.md"), "很长的背景".repeat(30000));
		const tooLong = await extract();
		expect(tooLong.usage).toEqual([]);
		expect(tooLong.failures).toHaveLength(1);
	});
	it("格式错误只纠正一次，拒绝空白、额外字段和未发送的编号。纠正也计用量", async () => {
		const { server, faux, extract } = await start(await tempDataDir());
		await setDreamModel(server.harness, server.dreaming, dream, Date.now);
		faux.setResponses([fauxAssistantMessage("好")]);
		await ask(server.daily, "演示改到周五");
		const [id] = await userEntryIds(server.daily);
		const { sent, respond } = capture();
		faux.setResponses([fauxAssistantMessage("坏结果"), respond]);
		expect((await extract()).completed).toHaveLength(1);
		expect(sent[0].prompt).toMatchObject({ content: INSTRUCTIONS + CORRECTION });
		for (const bad of [
			proposal(id, "  "),
			fauxAssistantMessage('说明\n```json\n{"candidates":[]}\n```'),
			fauxAssistantMessage('```json\n{"candidates":[]}\n```\n```\n{}\n```'),
			fauxAssistantMessage('```json\n{"candidates":[{"content":"虚构","entryIds":[99999]}]}\n```'),
			proposal(id + 999),
			fauxAssistantMessage(
				JSON.stringify({ candidates: [{ content: "多余字段", entryIds: [id], scope: "global" }] }),
			),
			calls(["note", { action: "delete" }]),
		]) {
			faux.setResponses([bad, bad, proposal(id)]);
			const result = await extract();
			expect(result.usage).toHaveLength(2);
			expect(result.failures).toHaveLength(1);
			expect(result.candidates).toEqual([]);
			expect(result.completed).toEqual([]);
		}
	});

	it("截断后按问答重新分段，拒绝跨段引用，保留成功段，认证失败就停止本轮", async () => {
		const { server, faux, extract } = await start(await tempDataDir());
		const { daily } = server;
		await setDreamModel(server.harness, server.dreaming, dream, Date.now);
		faux.setResponses([fauxAssistantMessage("好"), fauxAssistantMessage("收到")]);
		await ask(daily, "第一个问题");
		await ask(daily, "第二个问题");
		const [a, b] = await userEntryIds(daily);
		const last = (await entries(daily)).at(-1)?.id;
		const truncated = fauxAssistantMessage(JSON.stringify({ candidates: [{ content: "截断", entryIds: [a] }] }), {
			stopReason: "length",
		});
		faux.setResponses([truncated, proposal(b), proposal(b), proposal(b, "第二段")]);
		const result = await extract();
		expect(result.candidates).toEqual([{ id: "c1", conversationId: daily.id, content: "第二段", entryIds: [b] }]);
		expect(result.usage).toHaveLength(4);
		expect(result.failures).toHaveLength(1);
		expect(result.failures[0].through).toBeLessThan(b);
		expect(result.completed).toEqual([
			{ conversationId: daily.id, after: result.failures[0].through, through: last },
		]);
		const other = await newConversation(server);
		faux.setResponses([fauxAssistantMessage("好")]);
		await ask(other, "另一个问题");
		faux.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 unauthorized 原始报错" }),
			empty,
		]);
		const stopped = await extract();
		expect(stopped.usage).toHaveLength(1);
		expect(stopped.failures).toHaveLength(2);
		expect(stopped.stopped).toBeTruthy();
		expect(JSON.stringify(stopped)).not.toContain("原始报错");
	});

	it.each(["连续的汉字", "long English words ", "中英 mixed 😀\n"])(
		"短窗能拆，长窗不按固定 32K 切，原文逐字一致 %s",
		(unit) => {
			const original: Original = { entryId: 12, role: "user", time: "2026-12-12 09:00", text: unit.repeat(8000) };
			const small = budget(8000, 2000, "背景");
			const parts = chunks([original], small.available);
			expect(parts.length).toBeGreaterThan(1);
			expect(
				parts
					.flat()
					.map((p) => p.text)
					.join(""),
			).toBe(original.text);
			expect(parts.flat().every((p) => p.entryId === 12 && p.text.isWellFormed())).toBe(true);
			expect(chunks([original], budget(256000, 4096, "背景").available)).toEqual([[original]]);
		},
	);
});
