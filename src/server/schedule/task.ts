// 定时任务 tga.schedule（阶段文档 B-6 的 6.1、6.4、6.5）：pi-durable 的后台睡眠任务。到点往建它的对话里送一条用户消息，
// 周期的在同一次提交里接着睡，一次性的随之结束；被取消时以 aborted 结束。睡着时没有代码在跑，任务存在 tga.db 里，
// 重启以后照样到点；停机期间过了点的，pi-durable 在 resume() 以后马上跑一次。
import type { Context } from "@earendil-works/chord";
import { type ConversationId, defineTask, type RunningTask, type TaskRuntime } from "@earendil-works/pi-durable";
import { dueText, lateText, nextRun } from "./cron.ts";

/** 任务种类，存在任务记录的 kind 里；列出、取消、上限都按它找。 */
export const SCHEDULE_KIND = "tga.schedule";

/**
 * 任务的输入，建好以后不变（6.1）：送到哪个对话（就是建它的对话；阶段 C 要改送到别处时只改这一项）、整理好的 cron、
 * 是否周期、内容、第一次的时间和建的时间（都是 Harness 时钟的毫秒数），以及建它时正在回答的用户消息的条目编号（找不到时没有）。
 */
export type ScheduleInput = {
	readonly conversationId: ConversationId;
	readonly cron: string;
	readonly recurring: boolean;
	readonly content: string;
	readonly firstDue: number;
	readonly createdAt: number;
	readonly entryId?: number;
};

/** 任务的 checkpoint：wait 是刚建好、还没睡下，deliver 是到点该送了；due 是这一次的原定时间。 */
export type ScheduleCheckpoint =
	| { readonly phase: "wait"; readonly due: number }
	| { readonly phase: "deliver"; readonly due: number };

/** 送消息那一步看到的任务和运行接口。 */
type DeliverTask = RunningTask<ScheduleInput, Extract<ScheduleCheckpoint, { phase: "deliver" }>, null>;
type ScheduleRuntime = TaskRuntime<ScheduleInput, ScheduleCheckpoint, null, object>;

/** 定时任务的编号：s 加任务编号（pi-durable 分配，全局唯一），比如 s5200。 */
export function scheduleLabel(taskId: number): string {
	return `s${taskId}`;
}

/** 到点那条消息开头那行的前缀和结尾（全角方括号）。 */
const HEADER_START = "［定时任务 s";
const HEADER_END = "］";

/**
 * 到点送进对话的那条消息（6.4）：第一行是开头"［定时任务 s5200，周期，原定 2026-12-12 周六 09:00］"，一次性的写"只一次"，
 * 晚了不少于 1 分钟时在原定时间后面加"，晚了 2 小时 30 分"，方括号是全角的；第二行起是内容。
 * 晚了多少只算后端醒来送出时晚的，不算在收件箱里排队的时间。
 */
export function deliveryText(
	taskId: number,
	input: Pick<ScheduleInput, "recurring" | "content">,
	due: number,
	now: number,
	timeZone: string,
): string {
	const kind = input.recurring ? "周期" : "只一次";
	const late = lateText(now - due);
	const lateNote = late === undefined ? "" : `，晚了 ${late}`;
	return `${HEADER_START}${taskId}，${kind}，原定 ${dueText(due, timeZone)}${lateNote}${HEADER_END}\n${input.content}`;
}

/**
 * 去掉定时任务送来的消息开头那行（6.6）：第一行以"［定时任务 s"开头、以"］"结尾时去掉它，返回下面的内容；别的文字原样返回。
 * 自动附上找笔记前用它，免得开头那行里的"定时""任务""周期""原定"把不相干的笔记带出来。开发者自己打出同样的开头也会被去掉，
 * 和不区分定时任务送来的消息一致（DECISIONS 2026-12-11）。
 */
export function withoutScheduleHeader(text: string): string {
	const newline = text.indexOf("\n");
	const first = newline === -1 ? text : text.slice(0, newline);
	if (!first.startsWith(HEADER_START) || !first.endsWith(HEADER_END)) return text;
	return newline === -1 ? "" : text.slice(newline + 1);
}

/**
 * 到点那一步：对话不在了（正常不会发生）以 failed 结束，后台报告里记一行。否则在一次提交里送出消息并决定下一步：
 * whenBusy 是 followUp，对话空闲时马上开始回答，正在回答时进收件箱、等这次回答结束；requestId 防止重复送。
 * 周期的同时睡到下一次，一次性的同时结束，崩溃后重跑这一步也只送一次。下一次从"现在"往后找，所以停机期间错过几次也只补一次。
 */
async function deliver(task: DeliverTask, runtime: ScheduleRuntime, context: Context, timeZone: string): Promise<void> {
	const { input } = task;
	const { due } = task.state.checkpoint;
	const now = runtime.now();
	const handle = await runtime.conversation(input.conversationId, context);
	if (handle === undefined) {
		const message = `定时任务 ${scheduleLabel(runtime.taskId)} 要送到的对话 ${input.conversationId} 不存在`;
		runtime.report(new Error(message));
		await runtime.commit(() => ({ status: "terminal", outcome: { status: "failed", error: { message } } }), context);
		return;
	}
	const content = deliveryText(runtime.taskId, input, due, now, timeZone);
	// 时钟往回拨过时 now 可能早于 due：从两者中晚的那个往后找，同一次不会再送一遍。
	const next = input.recurring ? nextRun(input.cron, timeZone, Math.max(now, due)) : undefined;
	await runtime.commit(async (tx) => {
		// pi-durable 要求送消息排在这次提交的第一次表写入之前；任务的新状态由返回值和它一起写入。
		await handle.submit(tx, {
			type: "input",
			content,
			whenBusy: "followUp",
			requestId: `schedule:${runtime.taskId}:${due}`,
		});
		if (next === undefined) return { status: "terminal", outcome: { status: "completed", result: null } };
		return { status: "sleeping", until: next, checkpoint: { phase: "deliver", due: next } };
	}, context);
}

/**
 * 定时任务的定义，装在 TGA 扩展的 tasks 里。timeZone 是后端的系统时区（启动时读一次），开头那行的时间和周期的下一次都按它算；
 * 改了系统时区并重启以后，已经算好、正在等的那一次不变。
 * - wait：睡到第一次的时间，醒来进 deliver；
 * - deliver：见 deliver()；
 * - 取消（Harness.abortTask()）时 abort 直接以 aborted 结束。
 */
export function scheduleTask(timeZone: string) {
	return defineTask<ScheduleInput, ScheduleCheckpoint, null>({
		name: SCHEDULE_KIND,
		version: 1,
		initial: (input) => ({ phase: "wait", due: input.firstDue }),
		phases: {
			wait: (task, runtime, context) => {
				const { due } = task.state.checkpoint;
				return runtime.sleepUntil(due, { phase: "deliver", due }, context);
			},
			deliver: (task, runtime, context) => deliver(task, runtime, context, timeZone),
		},
		abort: (_task, runtime, context) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
	});
}

/** 定时任务的定义的类型，建任务时要用。 */
export type ScheduleTask = ReturnType<typeof scheduleTask>;
