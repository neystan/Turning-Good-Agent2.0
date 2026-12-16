// 回报（阶段文档 C-1 的 6.5）：worker 每答完一轮，后端往 Router（#1）的对话里写几条条目，都是写入（write），不叫醒 Router：
// 开发者直接在 worker 里说的话各一条 tga.worker-input，再一条 tga.worker-answer；Router 派的那句没答成时，派活任务写一条
// tga.worker-failed（dispatch.ts）。每条都有给人看的 data，和给 Router 的模型看的一行 model（一条用户消息）。
// 扩展 tga-report 给 worker 和子对话默认选用，Router 不选用（harness.ts）：afterRun 钩子在一轮正常答完以后要求建回报任务，
// 子对话不要。回报任务属于这个 worker，做完之前 worker 还算忙（pi-durable 的 afterRun）。
import type { Context } from "@earendil-works/chord";
import type { TextContent, UserMessage } from "@earendil-works/pi-ai";
import {
	type ConversationId,
	type Cursor,
	defineExtension,
	defineTask,
	type EntryDraft,
	type EntryId,
	type EntryRecord,
	type Extension,
	GenerationTask,
	hook,
	type RunningTask,
	runEndTask,
	type TaskRuntime,
	type ToolRegistration,
	type UserInput,
} from "@earendil-works/pi-durable";
import {
	BACKGROUND_HEADER,
	BACKGROUND_PREFIX,
	DISPATCH_PREFIX,
	RELAY_ANSWER_PREFIX,
	RELAY_PREFIX,
	SCHEDULE_HEADER,
	SCHEDULE_PREFIX,
	SUBAGENT_HEADER,
	workerAnswerRequestId,
	workerInputRequestId,
} from "../header-line.ts";
import { assistantText } from "../relay.ts";
import type { ScanSubmissions } from "../storage.ts";
import { SubagentDoc } from "../subagent/child.ts";
import { ROUTER_ID, taskTitle, workerLabel } from "./worker.ts";

/** 回报的扩展名。 */
export const REPORT_EXTENSION = "tga-report";
/** 回报任务的种类。 */
export const REPORT_KIND = "tga.worker-report";
/** 开发者直接在 worker 里说的话。 */
export const INPUT_ENTRY = "tga.worker-input";
/** worker 回答了一轮。 */
export const ANSWER_ENTRY = "tga.worker-answer";
/** Router 派的那句没答成。 */
export const FAILED_ENTRY = "tga.worker-failed";
/** 回答的文字最多存几个字（按码点数），超过的截掉。 */
export const TEXT_LIMIT = 20_000;
/** 分页读条目、提交记录时每页几条。 */
const PAGE_SIZE = 50;

/** 这一轮是怎么来的（6.5 的 cause）：Router 派的、开发者直接说的、定时任务、后台命令、子 agent 送回的。 */
export type Cause = "router" | "direct" | "schedule" | "background" | "subagent";

/**
 * 请求编号的前缀对应的起因，前缀都在 header-line.ts；都对不上的是开发者
 * 直接说的（CLI 的请求编号是随机的 UUID）。
 */
const CAUSES: readonly (readonly [prefix: string, cause: Cause])[] = [
	[DISPATCH_PREFIX, "router"],
	[SCHEDULE_PREFIX, "schedule"],
	[BACKGROUND_PREFIX, "background"],
	[RELAY_ANSWER_PREFIX, "subagent"],
	[RELAY_PREFIX, "subagent"],
];

/** 后端送来的消息开头那行的前缀，起因的编号紧跟在后面。 */
const HEADERS: Partial<Record<Cause, string>> = {
	schedule: SCHEDULE_HEADER,
	background: BACKGROUND_HEADER,
	subagent: SUBAGENT_HEADER,
};

/** 按请求编号认起因；没有请求编号时算开发者直接说的。 */
export function causeOf(requestId: string | undefined): Cause {
	return CAUSES.find(([prefix]) => requestId?.startsWith(prefix) === true)?.[1] ?? "direct";
}

/**
 * 起因的编号，写进记号和 data.causeId：s5200、b5300、a5400，就是消息开头那行里紧跟在前缀后面的那个（header-line.ts）。
 * Router 派的、直接说的没有；开头那行对不上时（正常不会有）为 undefined。
 */
export function causeLabel(cause: Cause, content: UserInput): string | undefined {
	const header = HEADERS[cause];
	if (header === undefined) return undefined;
	const text =
		typeof content === "string"
			? content
			: (content.find((block): block is TextContent => block.type === "text")?.text ?? "");
	if (!text.startsWith(header)) return undefined;
	const digits = /^\d+/u.exec(text.slice(header.length))?.[0];
	return digits === undefined ? undefined : `${header.at(-1)}${digits}`;
}

/** 记号里 worker 的写法：#12《车险》；没有标题时是 #12，后面空一格再接字。 */
function markerName(id: number, title: string): string {
	return title === "" ? `#${id} ` : `#${id}《${title}》`;
}

/** "回答了"后面写的起因：定时任务、后台命令、子 agent 引起的写明是哪个；Router 派的、开发者直接说的不写（6.5）。 */
function causeText(cause: Cause, label: string | undefined): string {
	const id = label === undefined ? "" : ` ${label}`;
	if (cause === "schedule") return `：定时任务${id}`;
	if (cause === "background") return `：后台命令${id} 跑完`;
	if (cause === "subagent") return `：子 agent${id} 回来了`;
	return "";
}

/** 给 Router 看的"回答了"：［worker #12《车险》回答了］，有起因时如 ［worker #2《日常》回答了：定时任务 s5200］。 */
export function answerMarker(id: number, title: string, cause: Cause, label: string | undefined): string {
	return `［worker ${markerName(id, title)}回答了${causeText(cause, label)}］`;
}

/** 开发者直接说的话下面那一行：［已发给 worker #12《车险》］。 */
export function inputMarker(id: number, title: string): string {
	return `［已发给 worker ${workerLabel(id, title)}］`;
}

/** 给 Router 看的"没答成"：［worker #13《成都出差》没答成：模型请求出错］。 */
export function failedMarker(id: number, title: string, reason: string): string {
	return `［worker ${markerName(id, title)}没答成：${reason}］`;
}

/** 给 Router 的模型看的一行：一条用户消息，带着时间（写入的 model 要带 timestamp，第 1 步核实）。 */
function modelLine(content: string, timestamp: number): UserMessage[] {
	return [{ role: "user", content, timestamp }];
}

/** 派活任务写的"没答成"条目（6.5）：data 是 { worker, title, reason }，reason 已经写成中文。 */
export function failedEntry(worker: number, title: string, reason: string, timestamp: number): EntryDraft {
	return {
		kind: FAILED_ENTRY,
		data: { worker, title, reason },
		model: modelLine(failedMarker(worker, title, reason), timestamp),
	};
}

/**
 * 存进 tga.worker-answer 的回答文字：超过 2 万字时只留前 2 万字，末尾写明完整的在哪个对话（6.5）。存一份副本，CLI 显示时
 * 不用再去读 worker 的对话。
 */
export function clippedAnswer(text: string, id: number, title: string): string {
	const chars = [...text];
	if (chars.length <= TEXT_LIMIT) return text;
	const rest = `回答太长，这里只转了前 ${TEXT_LIMIT} 个字；完整的在 ${markerName(id, title)}的对话里`;
	return `${chars.slice(0, TEXT_LIMIT).join("")}\n\n……（${rest}）`;
}

/** 用户消息的文字：图片写成"[图片]"（和 /list 的标题一样），别的原样。 */
function plainText(content: UserInput): string {
	if (typeof content === "string") return content;
	return content.map((block) => (block.type === "text" ? block.text : "[图片]")).join("");
}

/** 回报任务的输入：这一轮的第一条、回答和最后一条条目的编号（afterRun 钩子给的）。 */
export type ReportInput = { readonly first: number; readonly answer: number; readonly last: number };

type ReportCheckpoint = { readonly phase: "report" };
type ReportRuntime = TaskRuntime<ReportInput, ReportCheckpoint, null, object>;

/** 这一轮的一条用户消息：条目编号、内容、放进对话时记下的时间。 */
type RunInput = { readonly entry: number; readonly content: UserInput; readonly timestamp: number };

/** 读这一轮的条目（first 到 last；读的是原始记录，压缩不影响）：用户消息按先后，以及回答那一条。 */
async function runEntries(
	runtime: ReportRuntime,
	input: ReportInput,
	context: Context,
): Promise<{ inputs: RunInput[]; answer: EntryRecord | undefined }> {
	const inputs: RunInput[] = [];
	let answer: EntryRecord | undefined;
	let cursor: Cursor | undefined;
	do {
		const range = {
			minEntryId: input.first as EntryId,
			maxEntryId: input.last as EntryId,
			order: "ascending" as const,
		};
		const page = await runtime.entries(range, PAGE_SIZE, cursor, context);
		for (const entry of page.items) {
			if (entry.id === input.answer) answer = entry;
			const message = entry.model?.[0];
			if (entry.kind === "pi.user" && message?.role === "user") {
				inputs.push({ entry: entry.id, content: message.content, timestamp: message.timestamp });
			}
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return { inputs, answer };
}

/**
 * 这几条用户消息各自的请求编号：从新到旧扫这个对话的提交记录，都对上了就停（通常一两页）。排着的消息可能很晚才放进对话，
 * 不能按提交编号提前停（和 dreaming/source.ts 一样）。找不到的（正常不会有）当作没有请求编号。
 */
async function requestIdsOf(
	scan: ScanSubmissions,
	conversationId: ConversationId,
	entries: readonly number[],
	context: Context,
): Promise<Map<number, string | undefined>> {
	const wanted = new Set(entries);
	const found = new Map<number, string | undefined>();
	let cursor: Cursor | undefined;
	while (found.size < wanted.size) {
		const page = await scan({ conversationId, order: "descending" }, PAGE_SIZE, cursor, context);
		for (const submission of page.items) {
			if (submission.type !== "input" || submission.entry === undefined || !wanted.has(submission.entry)) continue;
			found.set(submission.entry, submission.requestId);
		}
		if (page.next === undefined) break;
		cursor = page.next;
	}
	return found;
}

/**
 * report：读这一轮的条目和请求编号，算出要写的几条，按顺序每条一次提交写进 Router，最后一条和结束任务在同一次提交里。
 * - 开发者直接说的（请求编号不是后端的前缀）各一条 tga.worker-input：data 是 { worker, title, entry, text }，给模型的是
 *   原话加一行"［已发给 worker …］"，时间是原话的发送时间；
 * - 再一条 tga.worker-answer：data 是 { worker, title, answer, cause, causeId?, text }，起因按这一轮最早的那条输入算；
 *   给模型的是"回答了"那一行，时间是现在。
 * 标题是这一刻的。Router 找不到（正常不会发生）时后台报告里记一行，直接结束。
 */
async function report(
	task: RunningTask<ReportInput, ReportCheckpoint, null>,
	runtime: ReportRuntime,
	context: Context,
	scan: ScanSubmissions,
): Promise<void> {
	const worker = runtime.conversationId;
	const { inputs, answer } = await runEntries(runtime, task.input, context);
	const requestIds = await requestIdsOf(
		scan,
		worker,
		inputs.map((item) => item.entry),
		context,
	);
	const title = await taskTitle(runtime, worker, context);
	const writes: { readonly requestId: string; readonly entry: EntryDraft }[] = [];
	for (const item of inputs) {
		if (causeOf(requestIds.get(item.entry)) !== "direct") continue;
		const text = plainText(item.content);
		writes.push({
			requestId: workerInputRequestId(item.entry),
			entry: {
				kind: INPUT_ENTRY,
				data: { worker, title, entry: item.entry, text },
				model: modelLine(`${text}\n${inputMarker(worker, title)}`, item.timestamp),
			},
		});
	}
	const first = inputs[0];
	const cause = causeOf(first === undefined ? undefined : requestIds.get(first.entry));
	const label = first === undefined ? undefined : causeLabel(cause, first.content);
	const text = clippedAnswer(assistantText(answer), worker, title);
	writes.push({
		requestId: workerAnswerRequestId(task.input.answer),
		entry: {
			kind: ANSWER_ENTRY,
			data: {
				worker,
				title,
				answer: task.input.answer,
				cause,
				...(label === undefined ? {} : { causeId: label }),
				text,
			},
			model: modelLine(answerMarker(worker, title, cause, label), runtime.now()),
		},
	});
	const router = await runtime.conversation(ROUTER_ID, context);
	if (router === undefined) {
		runtime.report(new Error(`回报任务 ${runtime.taskId}：找不到 Router（#${ROUTER_ID}）`));
		await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
		return;
	}
	for (const [index, write] of writes.entries()) {
		const last = index === writes.length - 1;
		await runtime.commit(async (tx) => {
			await router.submit(tx, { type: "write", ...write });
			return last ? { status: "terminal", outcome: { status: "completed", result: null } } : undefined;
		}, context);
	}
}

/**
 * 回报任务 tga.worker-report（6.5）：worker 的 afterRun 钩子要求建，属于这个 worker。请求编号按条目编号，后端重启以后任务
 * 从头重跑，已经写过的拿回原来的那条，不写两遍。开发者在 worker 里按 Esc 会停下它，以 aborted 结束，还没写的就不写了。
 * scan 是存储的 scanSubmissions，Harness 打开以后才拿得到，任务跑起来时才取。
 */
export function reportTask(scan: () => ScanSubmissions) {
	return defineTask<ReportInput, ReportCheckpoint, null>({
		name: REPORT_KIND,
		version: 1,
		initial: () => ({ phase: "report" }),
		phases: { report: (task, runtime, context) => report(task, runtime, context, scan()) },
		abort: (_task, runtime, context) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
	});
}

/**
 * 扩展 tga-report（6.5）：回报任务和 afterRun 钩子。钩子只在一轮正常答完以后调用（出错、被中止时不调用，那时由派活任务写
 * "没答成"）；子对话（有 tga.subagent 文档）和 Router 自己的一轮不回报。
 */
export function reportExtension(scan: () => ScanSubmissions): Extension<ToolRegistration> {
	const task = reportTask(scan);
	return defineExtension<ToolRegistration>({
		name: REPORT_EXTENSION,
		tasks: [task],
		hooks: [
			hook(GenerationTask, {
				afterRun: async (run, api, context) => {
					if (api.conversationId === ROUTER_ID) return undefined;
					if ((await api.snapshot(SubagentDoc, api.conversationId, context))?.parent !== undefined)
						return undefined;
					return { tasks: [runEndTask(task, { first: run.first, answer: run.answer, last: run.last })] };
				},
			}),
		],
	});
}
