// tasks 请求（阶段文档 B-8 的 6.3）经过后端的测试：假模型调用 schedule、subagent 和后台的 bash，建出三种任务，
// 经网关的 tasks 请求看分组、组的先后、组里的先后和每项的字段。主对话和子对话共用一个假模型，按最后一条消息里的指令回答。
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

/**
 * 假模型的一次回答：工具结果回"好了"，后端送来的子 agent、后台命令的消息回"收到"；其余按指令：
 * 建:<cron>:<周期|一次>:<内容>、取消:<编号>、派:<任务>、停:<编号>、后台:<命令>、问:<词>（答:<词>）、
 * 等:（挂住，直到被中止）。
 */
function answer(context: { messages: readonly Message[] }, options?: SimpleStreamOptions) {
	const last = context.messages.findLast((message) => message.role !== "system");
	const text = last === undefined ? "" : messageText(last);
	if (last?.role === "toolResult") return fauxAssistantMessage("好了");
	if (text.includes("［子 agent") || text.includes("［后台命令")) return fauxAssistantMessage("收到");
	let match = /建:([^:]+):(周期|一次):(.+)/u.exec(text);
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
	match = /停:(\S+)/u.exec(text);
	if (match !== null) return calls(["subagent", { action: "stop", id: match[1] }]);
	match = /后台:(.+)/u.exec(text);
	if (match !== null) return calls(["bash", { command: match[1], run_in_background: true }]);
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
	it("按为哪个对话干活分组，组头的标题、组的先后和 /list 一样；组里先定时任务（按下次）、再子 agent；取消了的、闲着的不列", async () => {
		const clock = new FakeClock(T0);
		const { server } = await setup(clock);
		expect(await tasks(server)).toEqual({ now: T0, groups: [] });

		const first = await newConversation(server);
		const second = await newConversation(server);
		await ask(first, "建:0 9 * * *:周期:每天的简报");
		const daily = await lastId(first);
		await ask(first, "建:0 15 24 12 *:一次:提醒打电话");
		const once = await lastId(first);
		await ask(second, "建:0 8 * * *:周期:第二个对话的提醒");
		const morning = await lastId(second);
		await ask(first, "派:等:一直做的活");
		const working = await lastId(first);
		// 第二个对话派的子 agent 很快答完，送回以后就闲着了。
		await ask(second, "派:问:很快");
		await waitForHeader(second, "［子 agent");

		const next = (cron: string) => checkCron(cron, systemZone, T0, 1).runs[0];
		const listed = await tasks(server);
		expect(listed.now).toBe(T0);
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
				],
			},
			{
				conversationId: first.id,
				title: "建:0 9 * * *:周期:每天的简报",
				tasks: [
					{
						kind: "schedule",
						id: daily,
						recurring: true,
						cron: "0 9 * * *",
						next: next("0 9 * * *"),
						delivering: false,
						content: "每天的简报",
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
					{ kind: "subagent", id: working, since: T0, message: "等:一直做的活" },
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
					[second.id, [morning]],
				]);
			},
			{ timeout: 10_000, interval: 50 },
		);
	}, 30_000);

	it.runIf(linux)(
		"后台命令：跑着的时候列在起它的对话下面，写明最多跑多久；跑完就不列了",
		async () => {
			const { server } = await setup();
			const conversation = await newConversation(server);
			await ask(conversation, "后台:sleep 3");
			const id = await lastId(conversation);
			const running = await tasks(server);
			expect(running.groups).toHaveLength(1);
			const [item] = running.groups[0]?.tasks ?? [];
			expect(item).toMatchObject({ kind: "command", id, timeoutSeconds: 1800, command: "sleep 3" });
			if (item?.kind !== "command") throw new Error("不是后台命令");
			expect(item.startedAt).toBeLessThanOrEqual(running.now);

			await waitForHeader(conversation, "［后台命令");
			expect((await tasks(server)).groups).toEqual([]);
		},
		30_000,
	);
});
