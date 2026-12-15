// B-10 第 1 步：经过网关选模型，观察 pi-durable 实际存下的起点和任务。只拨测试时钟，不等真的凌晨。
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import { DreamingDoc } from "../src/server/dreaming/task.ts";
import type { Server } from "../src/server/serve.ts";
import { anchorTask } from "../src/server/subagent/child.ts";
import { FakeClock } from "./fixtures/fake-clock.ts";
import { ask, entries, newConversation, start, tempDataDir } from "./fixtures/memory-server.ts";
import { connect } from "./fixtures/test-client.ts";

const ctx = BACKGROUND_CONTEXT;
const chat = { provider: "faux", modelId: "faux-1" };
const dream = { provider: "faux", modelId: "faux-2" };
const select = { type: "setDreamModel", model: dream } as const;

/** 测试日期按进程的本地时间构造，不用被测的 cron 函数算期望值。 */
function atThree(day: number): number {
	return new Date(2026, 11, day, 3).getTime();
}

/** 只找整理任务，连结束了的也算上，发现意外重建或多建。 */
function schedules(server: Server) {
	return server.harness.commit(async (tx) => (await tx.scanTasks({ kind: "tga.dreaming" }, 10)).items, ctx);
}

/** 等到唯一的后台任务睡到指定时间。 */
async function sleeping(server: Server, due: number) {
	return vi.waitFor(async () => {
		const tasks = await schedules(server);
		expect(tasks).toHaveLength(1);
		expect(tasks[0]).toMatchObject({
			conversationId: server.root.id,
			background: true,
			abortRequested: false,
			state: { status: "sleeping", until: due, checkpoint: { phase: "wake", due } },
		});
		return tasks[0].id;
	});
}

describe("记忆整理的模型、起点和唤醒", () => {
	it("没选、只看列表或选错模型都不启用，不自动借用聊天模型", async () => {
		const clock = new FakeClock(atThree(12) - 1);
		const { server } = await start(await tempDataDir(), {}, undefined, clock.options);
		const client = await connect(server.port, server.token);
		expect(await client.request({ type: "models" })).toMatchObject({ ok: true, value: { items: [chat, dream] } });
		expect(await client.request({ type: "setDreamModel", model: { ...dream, modelId: "missing" } })).toMatchObject({
			ok: false,
			error: { code: "not_found" },
		});
		await clock.advanceTo(atThree(13));
		expect(await server.harness.snapshot(DreamingDoc, ctx)).toBeUndefined();
		expect(await schedules(server)).toEqual([]);
		expect(await entries(server.root)).toEqual([]);
	});

	it("重复关闭不创建任务，关闭期间重启不请求模型，重开沿用单个任务只处理新消息", async () => {
		const dir = await tempDataDir();
		const clock = new FakeClock(atThree(12) - 1);
		const { server, faux } = await start(dir, {}, undefined, clock.options);
		const client = await connect(server.port, server.token);
		const off = { type: "setDreamModel", model: null } as const;
		expect(await client.request(off)).toMatchObject({ ok: true });
		expect(await schedules(server)).toEqual([]);
		expect(await client.request(select)).toMatchObject({ ok: true });
		const id = await sleeping(server, atThree(12));
		faux.setResponses([fauxAssistantMessage("旧回复"), fauxAssistantMessage("{}"), fauxAssistantMessage("{}")]);
		await ask(server.daily, "未成功的旧消息");
		await clock.advanceTo(atThree(12));
		expect(await sleeping(server, atThree(13))).toBe(id);
		expect((await server.harness.snapshot(DreamingDoc, ctx))?.pending?.ranges).toHaveLength(1);
		for (const _ of [1, 2]) expect(await client.request(off)).toMatchObject({ ok: true });
		expect(await client.request({ type: "models" })).toEqual({
			type: "result",
			id: expect.any(String),
			ok: true,
			value: { items: [chat, dream] },
		});
		expect((await server.harness.snapshot(DreamingDoc, ctx))?.pending).toBeUndefined();
		faux.setResponses([fauxAssistantMessage("关闭期间回复")]);
		await ask(server.daily, "关闭期间消息");
		await client.close();
		await server.close();
		clock.jumpTo(atThree(15));
		const next = await start(dir, {}, undefined, clock.options);
		expect(await sleeping(next.server, atThree(16))).toBe(id);
		expect(next.faux.state.callCount).toBe(0);
		const reopened = await connect(next.server.port, next.server.token);
		expect(await reopened.request(select)).toMatchObject({ ok: true });
		const seen: string[] = [];
		next.faux.setResponses([
			fauxAssistantMessage("新回复"),
			({ messages }) => {
				for (const m of JSON.parse(String(messages[1].content)).messages) seen.push(m.text);
				return fauxAssistantMessage('{"candidates":[]}');
			},
		]);
		await ask(next.server.daily, "新消息");
		await clock.advanceTo(atThree(16));
		expect(await sleeping(next.server, atThree(17))).toBe(id);
		expect(seen).toEqual(["新消息", "新回复"]);
		expect((await next.server.root.agent(ctx)).model).toEqual(chat);
	});

	it("整理任务已经结束（比如达到重启上限）：再选模型补建一条，进度和待办保留；之后重选、关了再开、同时选都只有一条没结束的", async () => {
		const clock = new FakeClock(atThree(12) - 1);
		const { server, faux } = await start(await tempDataDir(), {}, undefined, clock.options);
		const a = await connect(server.port, server.token);
		const b = await connect(server.port, server.token);
		expect(await a.request(select)).toMatchObject({ ok: true });
		const first = await sleeping(server, atThree(12));
		faux.setResponses([fauxAssistantMessage("旧回复"), fauxAssistantMessage("{}"), fauxAssistantMessage("{}")]);
		await ask(server.daily, "未成功的旧消息");
		await clock.advanceTo(atThree(12));
		expect(await sleeping(server, atThree(13))).toBe(first);
		const before = await server.harness.snapshot(DreamingDoc, ctx);
		expect(before?.pending?.ranges).toHaveLength(1);

		// 用中止让唯一的任务进入终态：和达到重启上限以后一样，模型还存着，却没有可运行的任务。
		await server.harness.abortTask(first, ctx);
		/** 整理任务里还没结束的。 */
		const live = async () => (await schedules(server)).filter((task) => task.state.status !== "terminal");
		await vi.waitFor(async () => expect(await live()).toEqual([]));
		expect(await a.request({ type: "models" })).toMatchObject({ ok: true, value: { dreamModel: dream } });

		expect(await a.request(select)).toMatchObject({ ok: true });
		const [second] = await live();
		expect(second).toMatchObject({ state: { status: "sleeping", until: atThree(13) } });
		expect(second?.id).not.toBe(first);
		expect(await server.harness.snapshot(DreamingDoc, ctx)).toEqual(before);

		const off = { type: "setDreamModel", model: null } as const;
		expect(await a.request(select)).toMatchObject({ ok: true });
		expect(await a.request(off)).toMatchObject({ ok: true });
		for (const reply of await Promise.all([a.request(select), b.request(select)])) {
			expect(reply).toMatchObject({ ok: true });
		}
		expect((await live()).map((task) => task.id)).toEqual([second?.id]);
		expect(await schedules(server)).toHaveLength(2);
	});

	it("选择和关闭按到达的顺序生效：不等回应连着发，后发的关闭不会被先发的选择盖掉，反过来也一样", async () => {
		const clock = new FakeClock(atThree(12) - 60_000);
		const { server } = await start(await tempDataDir(), {}, undefined, clock.options);
		const client = await connect(server.port, server.token);
		const off = { type: "setDreamModel", model: null } as const;
		/** 现在保存着的整理模型。 */
		const saved = async () => (await server.harness.snapshot(DreamingDoc, ctx))?.model;
		expect(await client.request(select)).toMatchObject({ ok: true });
		for (let round = 0; round < 3; round++) {
			for (const reply of await Promise.all([client.request(select), client.request(off)])) {
				expect(reply).toMatchObject({ ok: true, value: null });
			}
			expect(await saved()).toBeUndefined();
			for (const reply of await Promise.all([client.request(off), client.request(select)])) {
				expect(reply).toMatchObject({ ok: true, value: null });
			}
			expect(await saved()).toEqual(dream);
		}
		expect(await schedules(server)).toHaveLength(1);
	});

	it("首次并发选择只建一个任务，保存各主对话末尾，跳过子对话。换模型不移动起点", async () => {
		const clock = new FakeClock(atThree(12) - 60_000);
		const { server, faux } = await start(await tempDataDir(), {}, undefined, clock.options);
		const a = await connect(server.port, server.token);
		const b = await connect(server.port, server.token);
		const other = await newConversation(server);
		const empty = await newConversation(server);
		faux.setResponses([fauxAssistantMessage("甲的回答"), fauxAssistantMessage("乙的回答")]);
		await ask(server.daily, "甲的旧消息");
		await ask(other, "乙的旧消息");
		// C-1 的整理还认 #1（Router）：两个 worker 答完往它写了回报，起点是它最后一条。C-2 以后整理只认 worker。
		const positions = {
			[server.root.id]: (await entries(server.root)).at(-1)?.id,
			[server.daily.id]: (await entries(server.daily)).at(-1)?.id,
			[other.id]: (await entries(other)).at(-1)?.id,
			[empty.id]: 0,
		};
		await server.daily.commit(async (tx) => {
			const anchor = await tx.createTask(anchorTask, null, {
				ownership: { kind: "conversation" },
				background: true,
			});
			await tx.createConversation({ ownership: { kind: "task", taskId: anchor } });
		}, ctx);
		// 直接观察持久化提交，确认起点和调度不会只存下一半。
		const atomic: boolean[] = [];
		const observation = server.harness.observeCommits({
			advance({ changes }) {
				if (changes.some((change) => change.type === "document" && change.record.kind === "tga.dreaming")) {
					atomic.push(changes.some((change) => change.type === "task" && change.value.kind === "tga.dreaming"));
				}
			},
			end() {},
		});
		const replies = await Promise.all([a.request(select), b.request(select)]);
		for (const reply of replies) expect(reply).toMatchObject({ ok: true, value: null });
		observation.detach();
		expect(atomic[0]).toBe(true);
		const id = await sleeping(server, atThree(12));
		expect(await server.harness.snapshot(DreamingDoc, ctx)).toEqual({ model: dream, positions });
		expect((await server.root.agent(ctx)).model).toEqual(chat);
		expect((await other.agent(ctx)).model).toEqual(chat);
		const created = await b.request({ type: "create", modelFrom: other.id });
		if (!created.ok) throw new Error(created.error.message);
		const { conversationId } = created.value as { conversationId: ConversationId };
		const added = await server.harness.conversation(conversationId, ctx);
		expect((await added?.agent(ctx))?.model).toEqual(chat);
		expect(await b.request({ type: "models" })).toMatchObject({ ok: true, value: { dreamModel: dream } });
		faux.setResponses([fauxAssistantMessage("新增回答")]);
		await ask(other, "启用后的消息");
		expect(await b.request({ type: "setDreamModel", model: chat })).toMatchObject({ ok: true, value: null });
		expect(await a.request({ type: "models" })).toMatchObject({ ok: true, value: { dreamModel: chat } });
		expect(await server.harness.snapshot(DreamingDoc, ctx)).toEqual({ model: chat, positions });
		expect(await sleeping(server, atThree(12))).toBe(id);
	});

	it("已有对话超过一页也能取到末尾，恰好 3 点启用从明天开始", async () => {
		const clock = new FakeClock(atThree(12));
		const { server, faux } = await start(await tempDataDir(), {}, undefined, clock.options);
		await server.harness.commit(async (tx) => {
			for (let i = 0; i < 100; i++) await tx.createConversation({ ownership: { kind: "ownerless" } });
		}, ctx);
		const last = await newConversation(server);
		faux.setResponses([fauxAssistantMessage("末页的旧回答")]);
		await ask(last, "末页的旧消息");
		const client = await connect(server.port, server.token);
		expect(await client.request(select)).toMatchObject({ ok: true });
		await sleeping(server, atThree(13));
		const state = await server.harness.snapshot(DreamingDoc, ctx);
		// 建的 100 个、最后一个，加上 #1（Router）和《日常》。
		expect(Object.keys(state!.positions)).toHaveLength(103);
		expect(state!.positions[last.id]).toBe((await entries(last)).at(-1)?.id);
	});

	it("到点只醒一次，不发消息、只提取一次新增原话，Esc 和 /tasks 都不影响它。停机错过多天只补一次", async () => {
		const dir = await tempDataDir();
		const clock = new FakeClock(atThree(12) - 1);
		const { server, faux } = await start(dir, {}, undefined, clock.options);
		const client = await connect(server.port, server.token);
		expect(await client.request(select)).toMatchObject({ ok: true });
		const id = await sleeping(server, atThree(12));
		const initial = { model: dream, positions: { [server.root.id]: 0, [server.daily.id]: 0 } };
		faux.setResponses([
			fauxAssistantMessage("启用后的回复"),
			fauxAssistantMessage('{"candidates":[]}'),
			fauxAssistantMessage("不应被调用"),
		]);
		await ask(server.daily, "待提取");
		const before = await entries(server.daily);
		expect(await client.request({ type: "abort", conversationId: server.daily.id })).toMatchObject({ ok: true });
		expect(await client.request({ type: "tasks" })).toMatchObject({ ok: true, value: { groups: [] } });
		expect(await sleeping(server, atThree(12))).toBe(id);
		expect(await server.harness.snapshot(DreamingDoc, ctx)).toEqual(initial);
		await clock.advanceTo(atThree(12));
		initial.positions[server.daily.id] = before.at(-1)!.id;
		// 《日常》答完往 Router（#1）写了回报，整理还认 #1（C-2 以后只认 worker），读到它最后一条。
		initial.positions[server.root.id] = (await entries(server.root)).at(-1)!.id;
		expect(await sleeping(server, atThree(13))).toBe(id);
		expect(await server.harness.snapshot(DreamingDoc, ctx)).toEqual(initial);
		expect(await entries(server.daily)).toEqual(before);
		expect(faux.getPendingResponseCount()).toBe(1);
		await client.close();
		await server.close();

		clock.jumpTo(atThree(16) + 1000);
		const { server: restarted } = await start(dir, {}, undefined, clock.options);
		expect(await sleeping(restarted, atThree(17))).toBe(id);
		expect(await restarted.harness.snapshot(DreamingDoc, ctx)).toEqual(initial);
		expect(await entries(restarted.daily)).toEqual(before);
		const reopened = await connect(restarted.port, restarted.token);
		expect(await reopened.request({ type: "models" })).toMatchObject({ ok: true, value: { dreamModel: dream } });
		// 让正在运行的后端一次跨过三个唤醒点，逐次记录睡眠，防止逐日追跑后最终时间也恰好正确。
		const sleeps: number[] = [];
		const observation = restarted.harness.observeCommits({
			advance({ changes }) {
				for (const change of changes) {
					if (change.type === "task" && change.value.id === id && change.value.state.status === "sleeping") {
						sleeps.push(change.value.state.until);
					}
				}
			},
			end() {},
		});
		await clock.advanceTo(atThree(19));
		expect(await sleeping(restarted, atThree(20))).toBe(id);
		observation.detach();
		expect(sleeps).toEqual([atThree(20)]);
	});
});
