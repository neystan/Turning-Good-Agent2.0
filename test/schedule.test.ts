// 定时任务（阶段文档 B-6）经过后端的测试：假模型调用 schedule，后端用假时钟，拨钟让定时任务到点。
// 后端按系统时区算时间，期望的时间也按系统时区算（cron.ts 的写法另有固定时区的测试）。
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type AssistantMessage, fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { Conversation, TaskId } from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import { minuteText } from "../src/server/memory/notes.ts";
import { CRON_USAGE, checkCron, nextRun } from "../src/server/schedule/cron.ts";
import { liveSchedules } from "../src/server/schedule/tool.ts";
import type { Server } from "../src/server/serve.ts";
import { dateTimeText } from "../src/shared/time-parts.ts";
import { FakeClock } from "./fixtures/fake-clock.ts";
import {
	ask,
	calls,
	entries,
	newConversation,
	noteFile,
	results,
	start,
	tempDataDir,
} from "./fixtures/memory-server.ts";

const ctx = BACKGROUND_CONTEXT;
const systemZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
/** 假时钟的起点：2026-12-11 14:30（UTC），是个周五。 */
const T0 = Date.UTC(2026, 11, 11, 14, 30);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** 按系统时区写的时间，和后端写的一样。 */
const at = (time: number) => dateTimeText(time, systemZone);
/** cron 从 after 往后的前 count 次（按系统时区）。 */
const runsOf = (cron: string, count: number, after = T0) => checkCron(cron, systemZone, after, count).runs;

/** 在假时钟上启动后端。 */
function startAt(dataDir: string, clock: FakeClock) {
	return start(dataDir, {}, undefined, clock.options);
}

/** 定时任务的记录：label 是 s5200 这样的编号。 */
function taskOf(server: Server, label: string) {
	return server.harness.getTask(Number(label.slice(1)) as TaskId, ctx);
}

/** 等到定时任务睡下（建好以后它先跑一步才睡下），返回它的记录。 */
async function sleeping(server: Server, label: string) {
	return vi.waitFor(
		async () => {
			const record = await taskOf(server, label);
			expect(record?.state.status).toBe("sleeping");
			return record!;
		},
		{ timeout: 5000 },
	);
}

/** 对话里用户消息的文字，按顺序。 */
async function userTexts(conversation: Conversation): Promise<string[]> {
	return (await entries(conversation))
		.filter((entry) => entry.kind === "pi.user")
		.map((entry) => {
			const content = entry.model?.[0]?.content;
			return typeof content === "string" ? content : JSON.stringify(content);
		});
}

/** 对话里 TGA 的文字回答，按顺序。 */
async function answerTexts(conversation: Conversation): Promise<string[]> {
	return (await entries(conversation)).flatMap((entry) => {
		const message = entry.model?.[0];
		if (entry.kind !== "pi.assistant" || message?.role !== "assistant") return [];
		const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
		return text === "" ? [] : [text];
	});
}

/** 等到对话里有 count 条用户消息，再等它回答完、空闲下来。 */
async function waitForUsers(conversation: Conversation, count: number): Promise<string[]> {
	await vi.waitFor(async () => expect(await userTexts(conversation)).toHaveLength(count), { timeout: 5000 });
	await conversation.waitForIdle(ctx);
	return userTexts(conversation);
}

/** 假模型的一次回答：先记下这次请求里最后一条用户消息的文字（模型看到的样子）。 */
function noting(seen: string[], message: AssistantMessage) {
	return (context: { messages: readonly { role: string; content: unknown }[] }) => {
		const last = context.messages.filter((item) => item.role === "user").at(-1);
		seen.push(typeof last?.content === "string" ? last.content : JSON.stringify(last?.content));
		return message;
	};
}

/** 在对话里让假模型调用一次 schedule 建定时任务，返回编号（s5200 这样）。 */
async function create(
	conversation: Conversation,
	faux: Awaited<ReturnType<typeof start>>["faux"],
	args: { cron: string; content: string; recurring?: boolean },
): Promise<string> {
	faux.setResponses([calls(["schedule", { action: "create", ...args }]), fauxAssistantMessage("设好了")]);
	await ask(conversation, `建一个定时任务：${args.content}`);
	const created = (await results(conversation)).at(-1);
	expect(created?.isError).toBe(false);
	return created?.details?.id as string;
}

describe("建：schedule create", () => {
	it("周期和一次性都能建：结果写出算出来的时间（带年份和星期），details 给 CLI；任务是属于这个对话的后台任务", async () => {
		const dataDir = await tempDataDir();
		const clock = new FakeClock(T0);
		const { server, faux } = await startAt(dataDir, clock);
		const conversation = await newConversation(server);
		faux.setResponses([
			calls(
				["schedule", { action: "create", cron: " 0  9 * * * ", content: "\n给用户写今天的简报：\n查天气。 " }],
				[
					"schedule",
					{ action: "create", cron: "0 15 12 12 *", content: "提醒用户给房东打电话。", recurring: false },
				],
			),
			fauxAssistantMessage("设好了"),
		]);
		await ask(conversation, "每天早上 9 点给我写简报；明天下午 3 点提醒我给房东打电话。");
		const [userEntry] = (await entries(conversation)).filter((entry) => entry.kind === "pi.user");

		const [daily, once] = await results(conversation);
		const [first, second, third] = runsOf("0 9 * * *", 3) as [number, number, number];
		const dailyId = daily?.details?.id as string;
		expect(daily).toEqual({
			toolName: "schedule",
			isError: false,
			text: `设好了 ${dailyId}（周期，0 9 * * *）：下次 ${at(first)}，之后 ${at(second)}、${at(third)}。`,
			details: {
				action: "create",
				id: dailyId,
				recurring: true,
				cron: "0 9 * * *",
				next: first,
				content: "给用户写今天的简报：\n查天气。",
			},
		});
		const onceAt = runsOf("0 15 12 12 *", 1)[0]!;
		const onceId = once?.details?.id as string;
		expect(once).toEqual({
			toolName: "schedule",
			isError: false,
			text: `设好了 ${onceId}（只一次）：${at(onceAt)}。`,
			details: {
				action: "create",
				id: onceId,
				recurring: false,
				cron: "0 15 12 12 *",
				next: onceAt,
				content: "提醒用户给房东打电话。",
			},
		});
		// 编号是 s 加任务编号，两次不同。
		expect(dailyId).toMatch(/^s\d+$/);
		expect(onceId).not.toBe(dailyId);

		const record = await sleeping(server, dailyId);
		expect(record).toMatchObject({
			kind: "tga.schedule",
			conversationId: conversation.id,
			background: true,
			abortRequested: false,
			input: {
				conversationId: conversation.id,
				cron: "0 9 * * *",
				recurring: true,
				content: "给用户写今天的简报：\n查天气。",
				firstDue: first,
				createdAt: T0,
				entryId: userEntry?.id,
			},
			state: { status: "sleeping", until: first, checkpoint: { phase: "deliver", due: first } },
		});
		expect(record.abandonOnRestart).toBeUndefined();
		expect((await sleeping(server, onceId)).state).toMatchObject({ until: onceAt });
	});

	it("下一次离现在超过 300 天时多提醒一句：cron 没有年份，刚过去的时间算成明年", async () => {
		const dataDir = await tempDataDir();
		const clock = new FakeClock(T0);
		const { server, faux } = await startAt(dataDir, clock);
		const conversation = await newConversation(server);
		const id = await create(conversation, faux, {
			cron: "0 9 1 12 *",
			content: "提醒用户续费域名。",
			recurring: false,
		});
		const next = runsOf("0 9 1 12 *", 1)[0]!;
		const days = Math.floor((next - T0) / DAY);
		expect(days).toBeGreaterThan(300);
		expect((await results(conversation)).at(-1)?.text).toBe(
			`设好了 ${id}（只一次）：${at(next)}。\n下次离现在 ${days} 天。cron 没有年份，刚过去的时间会算成明年；不是你要的，就取消重建。`,
		);
	});

	it("参数配错、cron 写错、内容为空或太长时出错，说明错在哪、怎么写；内容按码点数，2000 个正好可以", async () => {
		const dataDir = await tempDataDir();
		const clock = new FakeClock(T0);
		const { server, faux } = await startAt(dataDir, clock);
		const conversation = await newConversation(server);
		faux.setResponses([
			calls(
				["schedule", { action: "create", content: "提醒用户喝水。" }],
				["schedule", { action: "create", cron: "0 9 * * *" }],
				["schedule", { action: "create", cron: "0 9 * *", content: "提醒用户喝水。" }],
				["schedule", { action: "create", cron: "@daily", content: "提醒用户喝水。" }],
				["schedule", { action: "create", cron: "61 9 * * *", content: "提醒用户喝水。" }],
				["schedule", { action: "create", cron: "0 9 30 2 *", content: "提醒用户喝水。" }],
				["schedule", { action: "create", cron: "0 9 * * *", content: " \n " }],
				["schedule", { action: "create", cron: "0 9 * * *", content: "字".repeat(2001) }],
				["schedule", { action: "create", cron: "0 9 * * *", content: "😀".repeat(2000) }],
				["schedule", { action: "cancel" }],
			),
			fauxAssistantMessage("好"),
		]);
		await ask(conversation, "试试各种写法");
		const all = await results(conversation);
		expect(all.map((result) => result.isError)).toEqual([
			true,
			true,
			true,
			true,
			true,
			true,
			true,
			true,
			false,
			true,
		]);
		const [noCron, noContent, four, daily, invalid, never, empty, long, , noId] = all.map((result) => result.text);
		for (const missing of [noCron, noContent]) {
			expect(missing).toContain(
				"建（create）要给 cron 和 content：cron 是 5 段的 cron（比如 0 9 * * *），content 是到点时要做的事；recurring 选填，默认 true（周期），只一次的填 false",
			);
		}
		expect(four).toContain(`cron「0 9 * *」有 4 段。${CRON_USAGE}`);
		expect(daily).toContain(`cron「@daily」有 1 段。${CRON_USAGE}`);
		expect(invalid).toMatch(/cron「61 9 \* \* \*」写得不对（.*61.*）。cron 要 5 段/u);
		expect(never).toContain(`cron「0 9 30 2 *」以后不会再响（比如 2 月 30 日这种不存在的日子）。${CRON_USAGE}`);
		expect(empty).toContain("content 是空的：写明到点时要做什么");
		expect(long).toContain("content 最多 2000 个字，这次有 2001 个；写得简短一些");
		expect(noId).toContain("取消（cancel）要给 id：要取消的定时任务的编号（比如 s5200），用 list 看");
	});

	it("所有对话里还在等的最多 50 个：第 51 个出错；取消一个以后又能建", async () => {
		const dataDir = await tempDataDir();
		const clock = new FakeClock(T0);
		const { server, faux } = await startAt(dataDir, clock);
		const conversation = await newConversation(server);
		const other = await newConversation(server);
		const make = (index: number): Parameters<typeof calls>[number] => [
			"schedule",
			{ action: "create", cron: "0 9 * * *", content: `第 ${index} 个。` },
		];
		faux.setResponses([
			calls(...Array.from({ length: 30 }, (_, index) => make(index + 1))),
			fauxAssistantMessage("好"),
		]);
		await ask(other, "建 30 个");
		faux.setResponses([
			calls(...Array.from({ length: 21 }, (_, index) => make(index + 31))),
			fauxAssistantMessage("好"),
		]);
		await ask(conversation, "再建 21 个");
		const all = await results(conversation);
		expect(all.slice(0, 20).every((result) => !result.isError)).toBe(true);
		expect(all[20]).toMatchObject({ isError: true });
		expect(all[20]?.text).toContain("定时任务最多 50 个，现在已经有 50 个；先用 list 看看，取消不用的");

		const first = (await results(other))[0]?.details?.id as string;
		faux.setResponses([calls(["schedule", { action: "cancel", id: first }], make(52)), fauxAssistantMessage("好")]);
		await ask(conversation, "取消一个再建");
		expect((await results(conversation)).slice(-2).map((result) => result.isError)).toEqual([false, false]);
	}, 30_000);

	it("两个对话同时争最后一个名额：恰好一个建成、一个出错，一共 50 个；取消一个以后又能建", async () => {
		const dataDir = await tempDataDir();
		const clock = new FakeClock(T0);
		const { server, faux } = await startAt(dataDir, clock);
		const conversation = await newConversation(server);
		const other = await newConversation(server);
		const make = (index: number): Parameters<typeof calls>[number] => [
			"schedule",
			{ action: "create", cron: "0 9 * * *", content: `第 ${index} 个。` },
		];
		faux.setResponses([
			calls(...Array.from({ length: 49 }, (_, index) => make(index + 1))),
			fauxAssistantMessage("好"),
		]);
		await ask(other, "建 49 个");

		// 两个对话的假模型都等到对方也到了，再一起给出创建调用。
		let arrived = 0;
		const gate = Promise.withResolvers<void>();
		const together = (index: number) => async () => {
			if (++arrived === 2) gate.resolve();
			await gate.promise;
			return calls(make(index));
		};
		faux.setResponses([together(50), together(51), fauxAssistantMessage("好"), fauxAssistantMessage("好")]);
		await Promise.all([ask(conversation, "建一个"), ask(other, "再建一个")]);
		const last = [(await results(conversation)).at(-1), (await results(other)).at(-1)];
		expect(last.map((result) => result?.isError).sort()).toEqual([false, true]);
		expect(last.find((result) => result?.isError)?.text).toContain("定时任务最多 50 个，现在已经有 50 个");
		expect(await server.harness.commit((tx) => liveSchedules(tx), ctx)).toHaveLength(50);

		const first = (await results(other))[0]?.details?.id as string;
		faux.setResponses([calls(["schedule", { action: "cancel", id: first }], make(52)), fauxAssistantMessage("好")]);
		await ask(conversation, "取消一个再建");
		expect((await results(conversation)).slice(-2).map((result) => result.isError)).toEqual([false, false]);
		expect(await server.harness.commit((tx) => liveSchedules(tx), ctx)).toHaveLength(50);
	}, 30_000);
});

describe("列出和取消：schedule list、cancel", () => {
	it("列出所有对话的，按下次时间排，写明本对话或对话 N、周期或只一次；取消别的对话的；取消已经结束的出错", async () => {
		const dataDir = await tempDataDir();
		const clock = new FakeClock(T0);
		const { server, faux } = await startAt(dataDir, clock);
		const a = await newConversation(server);
		const b = await newConversation(server);
		const long = `第一行\n第二行${"很长".repeat(60)}`;
		const yearly = await create(a, faux, { cron: "0 9 20 12 *", content: long });
		const once = await create(a, faux, { cron: "0 9 25 12 *", content: "提醒用户给房东打电话。", recurring: false });
		const own = await create(b, faux, { cron: "0 9 15 12 *", content: "B 的任务。" });
		const set = minuteText(T0, systemZone);
		// 换行换成空格，超过 100 个字截断。
		const shortened = `${[...`第一行 第二行${"很长".repeat(60)}`].slice(0, 100).join("")}…`;

		faux.setResponses([
			calls(
				["schedule", { action: "list" }],
				["schedule", { action: "cancel", id: yearly }],
				["schedule", { action: "cancel", id: ` ${once.slice(1)} ` }],
				["schedule", { action: "cancel", id: yearly }],
				["schedule", { action: "cancel", id: "abc" }],
				["schedule", { action: "list" }],
			),
			fauxAssistantMessage("好"),
		]);
		await ask(b, "列出、取消");
		const [listed, cancelled, cancelledOnce, again, unknown, after] = (await results(b)).slice(-6);
		expect(listed).toEqual({
			toolName: "schedule",
			isError: false,
			text: [
				"共 3 个定时任务：",
				`- ${own}（本对话；周期 0 9 15 12 *）下次 ${at(runsOf("0 9 15 12 *", 1)[0]!)}：B 的任务。（设于 ${set}）`,
				`- ${yearly}（对话 ${a.id}；周期 0 9 20 12 *）下次 ${at(runsOf("0 9 20 12 *", 1)[0]!)}：${shortened}（设于 ${set}）`,
				`- ${once}（对话 ${a.id}；只一次）下次 ${at(runsOf("0 9 25 12 *", 1)[0]!)}：提醒用户给房东打电话。（设于 ${set}）`,
			].join("\n"),
			details: { action: "list", count: 3 },
		});
		expect(cancelled).toEqual({
			toolName: "schedule",
			isError: false,
			text: `取消了 ${yearly}（对话 ${a.id}；周期 0 9 20 12 *）：${shortened}`,
			details: { action: "cancel", id: yearly, recurring: true, cron: "0 9 20 12 *", content: long },
		});
		expect(cancelledOnce).toMatchObject({
			isError: false,
			text: `取消了 ${once}（对话 ${a.id}；只一次）：提醒用户给房东打电话。`,
		});
		expect(again).toMatchObject({ isError: true });
		expect(again?.text).toContain(`找不到还在等的定时任务 ${yearly}，可能已经响完或者取消了；用 list 看看`);
		expect(unknown?.text).toContain("找不到还在等的定时任务 abc，可能已经响完或者取消了；用 list 看看");
		expect(after?.text).toBe(
			`共 1 个定时任务：\n- ${own}（本对话；周期 0 9 15 12 *）下次 ${at(runsOf("0 9 15 12 *", 1)[0]!)}：B 的任务。（设于 ${set}）`,
		);
		// 取消的任务以 aborted 结束，记录一直留着。
		expect((await taskOf(server, yearly))?.state).toMatchObject({
			status: "terminal",
			outcome: { status: "aborted" },
		});

		// 都取消了就没有。
		faux.setResponses([
			calls(["schedule", { action: "cancel", id: own }], ["schedule", { action: "list" }]),
			fauxAssistantMessage("好"),
		]);
		await ask(a, "取消 B 的，再列出");
		expect((await results(a)).at(-1)).toEqual({
			toolName: "schedule",
			isError: false,
			text: "现在没有定时任务。",
			details: { action: "list", count: 0 },
		});
	});

	it("取消只认定时任务：别的还在运行的任务（另一个对话正在进行的回答）报找不到，也不会被中止", async () => {
		const dataDir = await tempDataDir();
		const clock = new FakeClock(T0);
		const { server, faux } = await startAt(dataDir, clock);
		const a = await newConversation(server);
		const b = await newConversation(server);
		// 对话 B 的回答先不返回，等测试放行；这期间它的任务一直在运行。
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		faux.setResponses([
			async () => {
				started.resolve();
				await release.promise;
				return fauxAssistantMessage("B 的长任务做完了。");
			},
		]);
		await b.submit({ type: "input", content: "B 的长任务" }, ctx);
		await started.promise;
		const running = await server.harness.commit(async (tx) => {
			const page = await tx.scanTasks({ conversationId: b.id, status: "running" }, 10);
			return page.items.map((task) => ({ id: task.id, kind: task.kind }));
		}, ctx);
		const target = running.find((task) => task.kind !== "tga.schedule");
		if (target === undefined) throw new Error("对话 B 里没有正在运行的任务");

		faux.setResponses([calls(["schedule", { action: "cancel", id: `s${target.id}` }]), fauxAssistantMessage("好")]);
		await ask(a, "取消它");
		const cancelled = (await results(a)).at(-1);
		expect(cancelled).toMatchObject({ toolName: "schedule", isError: true });
		expect(cancelled?.text).toContain(`找不到还在等的定时任务 s${target.id}，可能已经响完或者取消了；用 list 看看`);

		release.resolve();
		await b.waitForIdle(ctx);
		expect((await answerTexts(b)).at(-1)).toBe("B 的长任务做完了。");
		expect((await server.harness.getTask(target.id, ctx))?.abortRequested).toBe(false);
	});
});

describe("到点", () => {
	it("对话空闲时：送进建它的对话，开头那行加内容，模型马上回答；周期的接着睡到下一次", async () => {
		const dataDir = await tempDataDir();
		const clock = new FakeClock(T0);
		const { server, faux } = await startAt(dataDir, clock);
		const conversation = await newConversation(server);
		const other = await newConversation(server);
		const id = await create(conversation, faux, { cron: "0 9 * * *", content: "给用户写今天的简报。" });
		const [first, second] = runsOf("0 9 * * *", 2) as [number, number];
		await sleeping(server, id);

		const seen: string[] = [];
		faux.setResponses([noting(seen, fauxAssistantMessage("今天的简报：晴。"))]);
		await clock.advanceTo(first);
		const users = await waitForUsers(conversation, 2);
		const delivered = `［定时任务 ${id}，周期，原定 ${at(first)}］\n给用户写今天的简报。`;
		expect(users[1]).toBe(delivered);
		// 模型看到的：时间标记照常加在最前面。
		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatch(/^\[\d{4}-\d{2}-\d{2} 周. \d{2}:\d{2} [+-]\d{2}:\d{2}\] ［定时任务 /u);
		expect(seen[0]?.endsWith(delivered)).toBe(true);
		expect((await answerTexts(conversation)).at(-1)).toBe("今天的简报：晴。");
		// 只送进建它的对话。
		expect(await userTexts(other)).toEqual([]);
		expect((await sleeping(server, id)).state).toMatchObject({ until: second, checkpoint: { due: second } });

		// 下一次照样到点。
		faux.setResponses([fauxAssistantMessage("明天的简报：雨。")]);
		await clock.advanceTo(second);
		expect((await waitForUsers(conversation, 3))[2]).toBe(
			`［定时任务 ${id}，周期，原定 ${at(second)}］\n给用户写今天的简报。`,
		);
	});

	it("对话正忙时：消息排在这次回答后面，回答中途一轮工具调用做完时也不插进来；一次性的送出就结束，列出时不再有它", async () => {
		const dataDir = await tempDataDir();
		const clock = new FakeClock(T0);
		const { server, faux } = await startAt(dataDir, clock);
		const conversation = await newConversation(server);
		const id = await create(conversation, faux, {
			cron: "0 15 12 12 *",
			content: "提醒用户给房东打电话。",
			recurring: false,
		});
		const due = runsOf("0 15 12 12 *", 1)[0]!;
		await sleeping(server, id);

		// 模型的第一次回答先不返回，对话一直在回答，等测试放行；放行以后先调用一次 recall，这一轮做完再给出回答。
		// 排在后面（followUp）的消息不会在这一轮做完时并进这次回答；插话（steer）的会。
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const seen: string[] = [];
		faux.setResponses([
			async () => {
				started.resolve();
				await release.promise;
				return calls(["recall", { action: "search_notes", query: "房东" }]);
			},
			noting(seen, fauxAssistantMessage("长任务做完了。")),
			fauxAssistantMessage("该给房东打电话了。"),
		]);
		await conversation.submit({ type: "input", content: "做个长任务" }, ctx);
		await started.promise;
		await clock.advanceTo(due);
		// 送出（进了收件箱）就结束了；对话还在回答，消息还没放进对话。
		await vi.waitFor(async () => expect((await taskOf(server, id))?.state.status).toBe("terminal"), {
			timeout: 5000,
		});
		expect((await taskOf(server, id))?.state).toMatchObject({ outcome: { status: "completed" } });
		expect(await userTexts(conversation)).toHaveLength(2);

		release.resolve();
		const users = await waitForUsers(conversation, 3);
		expect(users.slice(1)).toEqual([
			"做个长任务",
			`［定时任务 ${id}，只一次，原定 ${at(due)}］\n提醒用户给房东打电话。`,
		]);
		expect((await answerTexts(conversation)).slice(-2)).toEqual(["长任务做完了。", "该给房东打电话了。"]);
		// 工具调用那一轮做完、接着请求模型时，最后一条用户消息还是"做个长任务"。
		expect(seen).toHaveLength(1);
		expect(seen[0]).toContain("做个长任务");
		expect(seen[0]).not.toContain("［定时任务");

		// 响完的一次性任务不再算在等的里面。
		faux.setResponses([calls(["schedule", { action: "list" }]), fauxAssistantMessage("好")]);
		await ask(conversation, "现在有哪些定时任务？");
		expect((await results(conversation)).at(-1)?.text).toBe("现在没有定时任务。");
	});

	it("按 Esc（网关的 abort）不会取消定时任务", async () => {
		const dataDir = await tempDataDir();
		const clock = new FakeClock(T0);
		const { server, faux } = await startAt(dataDir, clock);
		const conversation = await newConversation(server);
		const id = await create(conversation, faux, { cron: "0 9 * * *", content: "给用户写今天的简报。" });
		const first = runsOf("0 9 * * *", 1)[0]!;
		await sleeping(server, id);

		// 模型的回答一直不返回，直到这次请求被中止（假模型等回答拿到手以后才看中止信号）。
		const started = Promise.withResolvers<void>();
		faux.setResponses([
			async (_context, options) => {
				started.resolve();
				const signal = options?.signal;
				if (signal !== undefined && !signal.aborted) {
					await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
				}
				return fauxAssistantMessage("不会用到");
			},
		]);
		await conversation.submit({ type: "input", content: "做个长任务" }, ctx);
		await started.promise;
		// 和网关处理 abort 一样：conversation.abort()，不带 background。
		await conversation.abort(ctx);
		const record = await sleeping(server, id);
		expect(record.abortRequested).toBe(false);

		faux.setResponses([fauxAssistantMessage("今天的简报：晴。")]);
		await clock.advanceTo(first);
		expect((await waitForUsers(conversation, 3))[2]).toBe(
			`［定时任务 ${id}，周期，原定 ${at(first)}］\n给用户写今天的简报。`,
		);
	});

	it("停机期间过了几次：重启后只补一次，开头写明晚了多少；周期的下一次从现在往后算", async () => {
		const dataDir = await tempDataDir();
		const clock = new FakeClock(T0);
		const before = await startAt(dataDir, clock);
		const conversation = await newConversation(before.server);
		const id = await create(conversation, before.faux, { cron: "0 9 * * *", content: "给用户写今天的简报。" });
		const [first] = runsOf("0 9 * * *", 1) as [number];
		await sleeping(before.server, id);
		await before.server.close();

		// 停机时跨过了三次原定时间。
		const now = first + 2 * DAY + 2 * HOUR + 30 * MINUTE;
		clock.jumpTo(now);
		const after = await startAt(dataDir, clock);
		after.faux.setResponses([fauxAssistantMessage("补上今天的简报。")]);
		const reopened = await after.server.harness.conversation(conversation.id, ctx);
		if (reopened === undefined) throw new Error("重启以后找不到对话");
		const users = await waitForUsers(reopened, 2);
		expect(users[1]).toBe(
			`［定时任务 ${id}，周期，原定 ${at(first)}，晚了 2 天 2 小时 30 分］\n给用户写今天的简报。`,
		);
		const next = nextRun("0 9 * * *", systemZone, now)!;
		expect((await sleeping(after.server, id)).state).toMatchObject({ until: next });
		// 只补了这一次。
		expect(await userTexts(reopened)).toHaveLength(2);
	});
});

describe("笔记", () => {
	it("到点那一轮记的笔记，来源是那条定时任务送来的消息", async () => {
		const dataDir = await tempDataDir();
		const clock = new FakeClock(T0);
		const { server, faux } = await startAt(dataDir, clock);
		const conversation = await newConversation(server);
		const id = await create(conversation, faux, { cron: "0 9 * * *", content: "给用户写今天的简报。" });
		const first = runsOf("0 9 * * *", 1)[0]!;
		await sleeping(server, id);

		faux.setResponses([
			calls(["note", { action: "add", scope: "conversation", content: "已经给用户发过第一份简报。" }]),
			fauxAssistantMessage("今天的简报：晴。"),
		]);
		await clock.advanceTo(first);
		await waitForUsers(conversation, 2);
		const delivered = (await entries(conversation)).filter((entry) => entry.kind === "pi.user").at(-1);
		const note = (await results(conversation)).at(-1);
		expect(note).toMatchObject({ toolName: "note", isError: false });
		const lines = (await noteFile(dataDir, `conversations/${conversation.id}.md`))?.split("\n") ?? [];
		expect(lines[2]).toBe("- 已经给用户发过第一份简报。");
		expect(lines[3]).toBe(
			`  〔${note?.details?.id}｜记：对话 ${conversation.id} · 条目 ${delivered?.id} · ${minuteText(first, systemZone)}〕`,
		);
	});

	it("自动附上不拿开头那行去搜：只和开头那行的字对得上的笔记不附，和内容对得上的照常附上", async () => {
		const dataDir = await tempDataDir();
		const clock = new FakeClock(T0);
		const { server, faux } = await startAt(dataDir, clock);
		const conversation = await newConversation(server);
		const other = await newConversation(server);
		// 先建定时任务、再记笔记：建的那句话附不上这两条，到点时它们都还没在这个对话里附过。
		const id = await create(conversation, faux, { cron: "0 9 * * *", content: "给用户写今天的简报：查天气。" });
		const first = runsOf("0 9 * * *", 1)[0]!;
		await sleeping(server, id);
		faux.setResponses([
			calls(
				["note", { action: "add", scope: "global", content: "公司的定时任务周期原定每周六检查。" }],
				["note", { action: "add", scope: "global", content: "用户的简报要先写天气。" }],
			),
			fauxAssistantMessage("记下了"),
		]);
		await ask(other, "记两条笔记");

		const seen: string[] = [];
		faux.setResponses([noting(seen, fauxAssistantMessage("今天的简报：晴。"))]);
		await clock.advanceTo(first);
		await waitForUsers(conversation, 2);
		// 模型看到的那条消息：开头那行和内容都在，后面附上的只有和内容对得上的那条。
		expect(seen[0]).toContain(`［定时任务 ${id}，周期，原定 ${at(first)}］\n给用户写今天的简报：查天气。`);
		expect(seen[0]).toContain("- 用户的简报要先写天气。");
		expect(seen[0]).not.toContain("公司的定时任务周期原定每周六检查。");
	});
});
