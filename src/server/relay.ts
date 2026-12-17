// 送信部件 tga.relay（阶段文档 B-7 的 6.6）：往一个对话送一条消息，等这一条的回答（有截止时间），把结果送回另一个对话。
// 子 agent 用它把任务和追问送进子对话、把回答送回主对话。
// 任务属于收回答的对话，标成后台：那个对话的 Esc、空闲等待碰不到它。后端重启以后 deliver 从头重跑，用同一个 requestId 送，
// pi-durable 认出是同一条，返回原来的回执接着等（第 1 步核实）。
import type { Context, JsonValue } from "@earendil-works/chord";
import {
	type ConversationId,
	defineTask,
	type EntryId,
	type EntryRecord,
	type RunningTask,
	type SettledSubmissionRecord,
	type Submission,
	type TaskRuntime,
} from "@earendil-works/pi-durable";
import { clip, collapseSpaces } from "../shared/text.ts";
import { relayAnswerRequestId, relayReportRequestId, relayRequestId } from "./header-line.ts";

/** 任务种类，存在任务记录的 kind 里；子 agent 的上限按它找。 */
export const RELAY_KIND = "tga.relay";

/** 到了截止时间读"最后说到"时，最多往回看几条条目。 */
const LAST_TEXT_SCAN = 50;
/** 出错原因里厂商给的文字最多几个字。 */
const DETAIL_LIMIT = 200;

/** 任务的输入，建好以后不变：送去的对话、收回答的对话、要送的消息、建的时间和截止时间（都是 Harness 时钟的毫秒数）。 */
export type RelayInput = {
	readonly target: ConversationId;
	readonly replyTo: ConversationId;
	readonly message: string;
	readonly createdAt: number;
	readonly deadline: number;
};

/** 等的结局：被回答了（回答的条目编号）、到了截止时间被停下（最后说的话）、出错了（原因，已经写成中文）。 */
export type RelayOutcome =
	| { readonly kind: "answer"; readonly answer: EntryId }
	| { readonly kind: "timeout"; readonly last: string }
	| { readonly kind: "error"; readonly reason: string };

/** 送回时交给写法的结果：被回答了时换成回答的文字，其余和结局一样。 */
export type RelayResult =
	| { readonly kind: "answer"; readonly text: string }
	| { readonly kind: "timeout"; readonly last: string }
	| { readonly kind: "error"; readonly reason: string };

/** 送回的消息怎么写，由调用方给（子 agent 的见 subagent/text.ts）。 */
export type RelayFormat = (input: RelayInput, result: RelayResult) => string;

/** 任务的 checkpoint：deliver 是送出并等着；report 是结局定了、该送回了。 */
export type RelayCheckpoint =
	| { readonly phase: "deliver" }
	| { readonly phase: "report"; readonly outcome: RelayOutcome };

type RelayRuntime = TaskRuntime<RelayInput, RelayCheckpoint, null, object>;
type RelayRecord<P extends RelayCheckpoint["phase"]> = RunningTask<
	RelayInput,
	Extract<RelayCheckpoint, { phase: P }>,
	null
>;

/** 回答条目（pi.assistant）里的文字，思考和工具调用不算，去掉首尾空白；别的条目、没有条目时为空。 */
export function assistantText(entry: EntryRecord | undefined): string {
	const message = entry?.model?.[0];
	if (entry?.kind !== "pi.assistant" || message?.role !== "assistant") return "";
	return message.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("\n")
		.trim();
}

/**
 * 没被回答的原因写成中文（pi-durable spec 8.3 列的几种），厂商给的文字合成一行、截到 200 个字。被中止、撤回（aborted）的
 * 不送回，不走这里；不认得的原因照原样写。
 */
export function unansweredText(reason: string, detail: JsonValue | undefined): string {
	const raw =
		typeof detail === "string" ? detail : detail === undefined || detail === null ? "" : JSON.stringify(detail);
	const extra = clip(collapseSpaces(raw), DETAIL_LIMIT);
	const withExtra = (text: string) => (extra === "" ? text : `${text}：${extra}`);
	switch (reason) {
		case "model_error":
			return withExtra("模型请求出错");
		case "no_model":
			return "没有可用的模型";
		case "turn_limit":
			return extra === "" ? "一轮里调用工具的次数到了上限" : `一轮里调用工具的次数到了上限（${extra} 次）`;
		case "faulted":
			return withExtra("出了故障");
		default:
			return withExtra(reason);
	}
}

/**
 * 等回执被结算，最多等到截止时间（用 Harness 的时钟，测试里拨假时钟就到）。到了截止时间为 undefined；重启时已经跨过了
 * 截止时间的，不等，直接为 undefined。阶段被中止（后端关闭）时 wait 抛出，阶段跟着抛出，重开以后从头重跑。
 */
async function waitUntil(
	submission: Submission,
	runtime: RelayRuntime,
	deadline: number,
	context: Context,
): Promise<SettledSubmissionRecord | undefined> {
	const remaining = deadline - runtime.now();
	if (remaining <= 0) return undefined;
	let disarm: (() => void) | undefined;
	try {
		return await new Promise<SettledSubmissionRecord | undefined>((resolve, reject) => {
			disarm = runtime.setTimer(() => resolve(undefined), remaining);
			submission.wait(context).then(resolve, reject);
		});
	} finally {
		disarm?.();
	}
}

/**
 * 到了截止时间以后，读送去的对话里这条消息之后最后一条有文字的回答：被停下时那条被中断的回答，或者调用工具前说的话。
 * 消息还没放进对话（after 为 undefined，一直在收件箱里排着）时没有。在只读的提交里读，读到的用变量带出来：
 * 任务的 commit 把回调的返回值当成任务的新状态（第 1 步踩过）。
 */
async function lastText(
	runtime: RelayRuntime,
	conversationId: ConversationId,
	after: EntryId | undefined,
	context: Context,
): Promise<string> {
	if (after === undefined) return "";
	let found = "";
	await runtime.commit(async (tx) => {
		const page = await tx.scanEntries(
			{ conversationId, minEntryId: (after + 1) as EntryId, order: "descending" },
			LAST_TEXT_SCAN,
		);
		found = page.items.map(assistantText).find((text) => text !== "") ?? "";
	}, context);
	return found;
}

/**
 * deliver：往 target 送消息（whenBusy 是 steer：正忙时在当前这一步做完以后并进去；requestId 防止重复送），拿着回执等它被结算，
 * 最多等到截止时间。
 * - 被回答了：结局"被回答"，带回答的条目编号；
 * - 到了截止时间：停下 target（正在做的回答停下，收件箱里排着的消息撤掉），恰好答完了的照"被回答"，否则结局"超时"，
 *   带最后说的话；
 * - 被别人中止或撤回（subagent 的"停"、开发者在那个对话里按 Esc、别的送信任务到点停下了它）：以 completed 结束，不送回；
 * - 其余原因（模型请求出错等）：结局"出错"。
 * 结局定了以后提交，下一步 report。
 */
async function deliver(task: RelayRecord<"deliver">, runtime: RelayRuntime, context: Context): Promise<void> {
	const { input } = task;
	const handle = await runtime.conversation(input.target, context);
	let outcome: RelayOutcome;
	if (handle === undefined) {
		outcome = { kind: "error", reason: `要送去的对话 ${input.target} 不存在` };
	} else {
		const submission = await handle.submit(
			{ type: "input", content: input.message, whenBusy: "steer", requestId: relayRequestId(runtime.taskId) },
			context,
		);
		const settled = await waitUntil(submission, runtime, input.deadline, context);
		if (settled === undefined) {
			await handle.abort(context);
			const after = await submission.status(context);
			outcome =
				after.status === "done" && after.answer !== undefined
					? { kind: "answer", answer: after.answer }
					: { kind: "timeout", last: await lastText(runtime, input.target, after.entry, context) };
		} else if (settled.status === "done" && settled.answer !== undefined) {
			outcome = { kind: "answer", answer: settled.answer };
		} else if (settled.reason === "aborted") {
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
			return;
		} else {
			outcome = { kind: "error", reason: unansweredText(settled.reason ?? "unknown", settled.detail) };
		}
	}
	if (context.abortSignal?.aborted) throw new Error("已中止");
	await runtime.commit(() => ({ status: "running", checkpoint: { phase: "report", outcome } }), context);
}

/**
 * report：在一次提交里往 replyTo 送消息（写法由调用方给）并结束。whenBusy 是 steer。requestId：被回答时是
 * relay-answer:<回答的条目编号>，两条消息被同一个回答回答了时只送回一次；其余是 relay:<任务编号>:report。
 * 被回答时在这次提交里先读回答条目：任务的 runtime.entry() 只读得到任务所在对话的条目，表的读又要排在 submit 之前。
 * 要送回的对话不在了（正常不会发生）时以 failed 结束，后台报告里记一行。
 */
async function report(
	task: RelayRecord<"report">,
	runtime: RelayRuntime,
	context: Context,
	format: RelayFormat,
): Promise<void> {
	const { input } = task;
	const { outcome } = task.state.checkpoint;
	const handle = await runtime.conversation(input.replyTo, context);
	if (handle === undefined) {
		const message = `送信任务 ${runtime.taskId} 要送回的对话 ${input.replyTo} 不存在`;
		runtime.report(new Error(message));
		await runtime.commit(() => ({ status: "terminal", outcome: { status: "failed", error: { message } } }), context);
		return;
	}
	await runtime.commit(async (tx) => {
		const result: RelayResult =
			outcome.kind === "answer" ? { kind: "answer", text: assistantText(await tx.entry(outcome.answer)) } : outcome;
		await handle.submit(tx, {
			type: "input",
			content: format(input, result),
			whenBusy: "steer",
			requestId:
				outcome.kind === "answer" ? relayAnswerRequestId(outcome.answer) : relayReportRequestId(runtime.taskId),
		});
		return { status: "terminal", outcome: { status: "completed", result: null } };
	}, context);
}

/**
 * 送信任务的定义，装在 TGA 扩展的 tasks 里。format 是送回的消息的写法。被中止（Harness.abortTask()；TGA 自己不这样做）时
 * 直接以 aborted 结束，不送回，送去的消息照样留在那个对话里。
 */
export function relayTask(format: RelayFormat) {
	return defineTask<RelayInput, RelayCheckpoint, null>({
		name: RELAY_KIND,
		version: 1,
		initial: () => ({ phase: "deliver" }),
		phases: {
			deliver: (task, runtime, context) => deliver(task, runtime, context),
			report: (task, runtime, context) => report(task, runtime, context, format),
		},
		abort: (_task, runtime, context) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
	});
}

/** 送信任务的定义的类型，建任务时要用。 */
export type RelayTask = ReturnType<typeof relayTask>;
