// tasks 请求（阶段文档 B-8 的 6.3）经过后端的测试：假模型调用 schedule、subagent 和后台的 bash，建出三种任务，
// 经网关的 tasks 请求看分组、组的先后、组里的先后和每项的字段。主对话和子对话共用一个假模型，按最后一条消息里的指令回答。
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	type AssistantMessage,
	fauxAssistantMessage,
	type Message,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { Conversation } from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import type { ResultValue } from "../src/protocol/messages.ts";
import { WorkerDoc } from "../src/server/router/worker.ts";
import { checkCron } from "../src/server/schedule/cron.ts";
import type { Server } from "../src/server/serve.ts";
import { FakeClock } from "./fixtures/fake-clock.ts";
import { ask, calls, entries, newConversation, results, start, tempDataDir } from "./fixtures/memory-server.ts";
import { connect } from "./fixtures/test-client.ts";
import { messageText } from "./fixtures/view.ts";

const ctx = BACKGROUND_CONTEXT;
const linux = process.platform === "linux";
const systemZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
/** 假时钟的起点：2026-12-12 06:00（UTC）。 */
const T0 = Date.UTC(2026, 11, 12, 6, 0);
const MINUTE = 60_000;

/**
 * 假模型的一次回答：工具结果回"好了"，后端送来的子 agent、后台命令的消息回"收到"；其余按指令：
 * 建:<cron>:<周期|一次>:<内容>（内容可以跨行）、取消:<编号>、派:<任务>、发:<编号>:<话>、停:<编号>、
 * 后台:<命令>（时限 3600 秒）、问:<词>（答:<词>）、等:（挂住，直到被中止）。
 */
function answer(context: { messages: readonly Message[] }, options?: SimpleStreamOptions) {
	const last = context.messages.findLast((message) => message.role !== "system");
	const text = last === undefined ? "" : messageText(last);
	if (last?.role === "toolResult") return fauxAssistantMessage("好了");
	if (text.includes("［子 agent") || text.includes("［后台命令")) return fauxAssistantMessage("收到");
	let match = /建:([^:]+):(周期|一次):(.+)/su.exec(text);
	if (match !== null) {
		return calls([
			"schedule",
			{ action: "create", cron: match[1], recurring: match[2] === "周期", content: match[3] },
		]);
	}
	match = /取消:(\S+)/u.exec(text);
	if (match !== null) return calls(["schedule", { action: "cancel", id: match[1] }]);
	match = /派:(.+)/u.exec(text);
	if (match !== null) return calls(["subagent", { action: "spawn", task: match[1] }]);
	match = /发:(\w+):(.+)/u.exec(text);
	if (match !== null) return calls(["subagent", { action: "send", id: match[1], message: match[2] }]);
	match = /停:(\S+)/u.exec(text);
	if (match !== null) return calls(["subagent", { action: "stop", id: match[1] }]);
	match = /后台:(.+)/u.exec(text);
	if (match !== null) return calls(["bash", { command: match[1], run_in_background: true, timeout: 3600 }]);
	match = /问:(\S+)/u.exec(text);
	if (match !== null) return fauxAssistantMessage(`答:${match[1]}`);
	if (text.includes("等:")) {
		return new Promise<AssistantMessage>((resolve) => {
			const done = () => resolve(fauxAssistantMessage("被停下了"));
			if (options?.signal?.aborted) done();
			else options?.signal?.addEventListener("abort", done, { once: true });
		});
	}
	return fauxAssistantMessage("没有指令");
}

/** 经网关发一次 tasks 请求。 */
async function tasks(server: Server): Promise<ResultValue["tasks"]> {
	const client = await connect(server.port, server.token);
	const result = await client.request({ type: "tasks" });
	await client.close();
	if (!result.ok) throw new Error(result.error.message);
	return result.value as ResultValue["tasks"];
}

/** 最后一次工具调用的结果里的编号（s5200、a5400、b5300 这样）。 */
async function lastId(conversation: Conversation): Promise<string> {
	const result = (await results(conversation)).at(-1);
	expect(result?.isError).toBe(false);
	const { id } = result?.details ?? {};
	if (typeof id !== "string") throw new Error("结果里没有编号");
	return id;
}

/** 等到对话里有一条开头是 header 的用户消息（后端送来的），并且对话空闲。 */
async function waitForHeader(conversation: Conversation, header: string, timeout = 20_000): Promise<void> {
	await vi.waitFor(
		async () => {
			const found = (await entries(conversation)).some(
				(entry) =>
					entry.kind === "pi.user" && messageText(entry.model?.[0] as { content: unknown }).includes(header),
			);
			expect(found).toBe(true);
		},
		{ timeout, interval: 50 },
	);
	await conversation.waitForIdle(ctx);
}

/** 用假时钟启动后端，假模型按 answer() 回答。 */
async function setup(clock?: FakeClock) {
	const dataDir = await tempDataDir();
	const started = await start(dataDir, {}, undefined, clock?.options);
	started.faux.setResponses(Array.from({ length: 200 }, () => answer));
	return started;
}

describe("tasks 请求", () => {
	it("按为哪个对话干活分组，组头的标题、组的先后和 /list 一样；组里先定时任务（按下次）、再子 agent；内容合成一行、只送前 200 个字；取消了的、闲着的不列", async () => {
		const clock = new FakeClock(T0);
		const { server } = await setup(clock);
		expect(await tasks(server)).toEqual({ now: T0, groups: [] });

		const first = await newConversation(server);
		const second = await newConversation(server);
		// 先建下次晚的，再建下次早的：组里按下次的时间排，不按编号。
		await ask(first, "建:0 15 24 12 *:一次:提醒打电话");
		const once = await lastId(first);
		await ask(first, `建:0 9 * * *:周期:  每天的简报\n第二行  有空格  ${"长".repeat(200)}`);
		const daily = await lastId(first);
		await ask(second, "建:0 8 * * *:周期:第二个对话的提醒");
		const morning = await lastId(second);
		// 下次的时间一样的，按编号排。
		await ask(second, "建:0 8 * * *:周期:同一时间的另一个");
		const alsoMorning = await lastId(second);
		await ask(first, "派:等:一直  做的活，这条消息要超过三十个字才能看出有没有被截短，所以写得长一点");
		const working = await lastId(first);
		// 第二个对话派的子 agent 很快答完，送回以后就闲着了。
		await ask(second, "派:问:很快");
		await waitForHeader(second, "［子 agent");
		// 过 5 分钟再看：now 是后端的时钟，子 agent 开始的时间还是派它的时候。
		await clock.advanceTo(T0 + 5 * MINUTE);

		const next = (cron: string) => checkCron(cron, systemZone, T0, 1).runs[0];
		const listed = await tasks(server);
		expect(listed.now).toBe(T0 + 5 * MINUTE);
		// 第二个对话最近有消息（子 agent 送回的回答），排在前面。
		expect(listed.groups).toEqual([
			{
				conversationId: second.id,
				title: "建:0 8 * * *:周期:第二个对话的提醒",
				tasks: [
					{
						kind: "schedule",
						id: morning,
						recurring: true,
						cron: "0 8 * * *",
						next: next("0 8 * * *"),
						delivering: false,
						content: "第二个对话的提醒",
					},
					{
						kind: "schedule",
						id: alsoMorning,
						recurring: true,
						cron: "0 8 * * *",
						next: next("0 8 * * *"),
						delivering: false,
						content: "同一时间的另一个",
					},
				],
			},
			{
				conversationId: first.id,
				title: "建:0 15 24 12 *:一次:提醒打电话",
				tasks: [
					{
						kind: "schedule",
						id: daily,
						recurring: true,
						cron: "0 9 * * *",
						next: next("0 9 * * *"),
						delivering: false,
						// 空白（包括换行）合成一个空格，只留前 200 个字。
						content: `每天的简报 第二行 有空格 ${"长".repeat(186)}`,
					},
					{
						kind: "schedule",
						id: once,
						recurring: false,
						cron: "0 15 24 12 *",
						next: next("0 15 24 12 *"),
						delivering: false,
						content: "提醒打电话",
					},
					{
						kind: "subagent",
						id: working,
						since: T0,
						message: "等:一直 做的活，这条消息要超过三十个字才能看出有没有被截短，所以写得长一点",
					},
				],
			},
		]);

		// 取消一次性的、停下子 agent 以后，第一个对话只剩周期的那个；它最近有消息，排到前面。
		// 停下以后，等着子 agent 的送信任务要稍后才结束，所以等一会儿再看。
		await ask(first, `取消:${once}`);
		await ask(first, `停:${working}`);
		await vi.waitFor(
			async () => {
				const after = await tasks(server);
				expect(after.groups.map((group) => [group.conversationId, group.tasks.map((item) => item.id)])).toEqual([
					[first.id, [daily]],
					[second.id, [morning, alsoMorning]],
				]);
			},
			{ timeout: 10_000, interval: 50 },
		);

		// Router 给 worker 起了标题（C-1 的 6.8）：组头和 /list 一样改用这个标题。
		await server.harness.commit(async (tx) => {
			(await tx.doc(WorkerDoc, second.id)).title = "出差";
		}, ctx);
		const titles = (await tasks(server)).groups.map((group) => group.title);
		expect(titles).toEqual(["建:0 15 24 12 *:一次:提醒打电话", "出差"]);
	}, 30_000);

	it("同一个对话里几个子 agent 在干活时，按手上那条消息送出的先后排，不按编号", async () => {
		const clock = new FakeClock(T0);
		const { server } = await setup(clock);
		const conversation = await newConversation(server);
		// 甲先派，很快答完，闲下来；乙后派，一直在干活。
		await ask(conversation, "派:问:甲");
		const early = await lastId(conversation);
		await waitForHeader(conversation, "［子 agent");
		await ask(conversation, "派:等:乙");
		const late = await lastId(conversation);
		// 过一分钟再给甲发一条一直做的：甲的编号小，手上那条消息却送得晚。
		await clock.advanceTo(T0 + MINUTE);
		await ask(conversation, `发:${early}:等:甲的第二件事`);
		expect((await tasks(server)).groups).toEqual([
			{
				conversationId: conversation.id,
				title: "派:问:甲",
				tasks: [
					{ kind: "subagent", id: late, since: T0, message: "等:乙" },
					{ kind: "subagent", id: early, since: T0 + MINUTE, message: "等:甲的第二件事" },
				],
			},
		]);
	}, 30_000);

	it.runIf(linux)(
		"后台命令：跑着的时候列在起它的对话下面，排在子 agent 前面，写明起的时间和最多跑多久；跑完就不列了",
		async () => {
			const { server } = await setup();
			const conversation = await newConversation(server);
			const before = Date.now();
			await ask(conversation, "后台:  sleep 5;   echo 好了");
			const after = Date.now();
			const command = await lastId(conversation);
			await ask(conversation, "派:等:后台测试里的子 agent");
			const child = await lastId(conversation);
			// 让"跑了多久"至少有 1 秒。
			await sleep(1100);
			const running = await tasks(server);
			expect(running.groups).toHaveLength(1);
			const [item, subagent] = running.groups[0]?.tasks ?? [];
			// 命令的空白合成一个空格、去掉首尾空白；时限是调用时给的。
			expect(item).toMatchObject({
				kind: "command",
				id: command,
				timeoutSeconds: 3600,
				command: "sleep 5; echo 好了",
			});
			if (item?.kind !== "command") throw new Error("不是后台命令");
			expect(item.startedAt).toBeGreaterThanOrEqual(before);
			expect(item.startedAt).toBeLessThanOrEqual(after);
			expect(running.now - item.startedAt).toBeGreaterThanOrEqual(1000);
			expect(subagent).toMatchObject({ kind: "subagent", id: child });

			await ask(conversation, `停:${child}`);
			await waitForHeader(conversation, "［后台命令");
			await vi.waitFor(async () => expect((await tasks(server)).groups).toEqual([]), {
				timeout: 10_000,
				interval: 50,
			});
		},
		30_000,
	);
});
