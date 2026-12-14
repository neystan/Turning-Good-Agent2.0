// 工具 schedule（阶段文档 B-6 的 6.3）：建、列出、取消定时任务。说明用英文（和其他工具一样），给模型的结果和报错用中文。
import type { Context, JsonValue } from "@earendil-works/chord";
import {
	type ConversationId,
	defineTool,
	type TaskId,
	type TaskRecord,
	type ToolExecutionApi,
	type Tx,
} from "@earendil-works/pi-durable";
import { bool, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { dateTimeText } from "../../shared/time-parts.ts";
import { minuteText } from "../memory/notes.ts";
import { latestUserEntry } from "../memory/tools.ts";
import { checkCron } from "./cron.ts";
import {
	SCHEDULE_KIND,
	type ScheduleCheckpoint,
	type ScheduleInput,
	type ScheduleTask,
	scheduleLabel,
} from "./task.ts";

/** 所有对话里同时还在等的定时任务最多几个。 */
export const SCHEDULE_LIMIT = 50;
/** 内容最多几个字，按码点数。 */
export const CONTENT_LIMIT = 2000;
/** 列出、取消的结果里，内容最多写几个字。 */
const SUMMARY_LIMIT = 100;
/** 下一次离现在超过这么多天时，建的结果里多提醒一句。 */
const FAR_DAYS = 300;
/** 一天的毫秒数。 */
const DAY = 86_400_000;
/** 分页扫任务记录时每页多少条。 */
const PAGE_SIZE = 100;

/**
 * 取消一个任务：就是 Harness.abortTask()。工具接口里没有能中止别人的任务的操作，扩展建好时 Harness 还没打开，
 * 所以由 harness.ts 在 Harness 打开以后接上。
 */
export type AbortTask = (id: TaskId, context: Context) => Promise<"marked" | "terminal">;

/** schedule 的说明（6.3）。其中的要求只是提示词里的约束，不是防线。 */
const SCHEDULE_DESCRIPTION = `Create, list, or cancel scheduled tasks. When a task's time comes, the backend sends its content into the conversation that created it as a user message that starts, right after its timestamp, with a header line such as "［定时任务 s5200，周期，原定 2026-12-12 周六 09:00］". You answer it like any other user message.
When to create: when the user asks for one (in so many words, or with requests like "tell me when it finishes" that need you to come back later), create it right away, then tell the user the time the tool computed. When you think one would help, propose it in your reply first and create it only after the user agrees. Schedule only as often as needed: every run is a full answer.
cron: 5 fields "minute hour day-of-month month day-of-week", in the time zone of the timestamps on user messages; for example 0 9 * * * (every day at 9:00) or 0 9 * * 1-5 (weekdays at 9:00). For a one-time task, fix the minute, hour, day, and month (for example 0 15 12 12 *) and set recurring to false. cron has no year: a fixed time that has just passed means the same day next year. To know the exact current time, run date with bash.
content: what to do at that time, written to stand on its own, because the conversation may have been compacted by then: what to do, for whom, and the specific requests the user made. Do not put the time or the schedule in it; the header says that.
To change a task: cancel it, then create a new one.
A user message with that header means the task's time has come. Its schedule is already set, so do what it says and do not create a task for it again. The user may not be watching: do what you can right away and put the results in your reply; for anything the user has to decide, say so clearly and wait for the user to come back. If there is nothing new, reply with one short line. When the header says it is late (晚了 …), the backend was down at the scheduled time: judge whether the task still makes sense, and mention the delay when it matters.
There can be at most ${SCHEDULE_LIMIT} scheduled tasks at a time, across all conversations. list shows those of every conversation, and cancel works on any of them.
Arguments: create needs cron and content (recurring defaults to true); list needs nothing; cancel needs id, such as s5200.`;

/** 每个动作缺参数时的说明。 */
const SCHEDULE_USAGE = {
	create:
		"建（create）要给 cron 和 content：cron 是 5 段的 cron（比如 0 9 * * *），content 是到点时要做的事；recurring 选填，默认 true（周期），只一次的填 false",
	cancel: "取消（cancel）要给 id：要取消的定时任务的编号（比如 s5200），用 list 看",
} as const;

/** 一个还在等的定时任务，列出、取消和 /tasks 要用的字段（在提交里从任务记录复制出来）。 */
export type LiveSchedule = {
	readonly id: number;
	readonly conversationId: number;
	readonly cron: string;
	readonly recurring: boolean;
	readonly content: string;
	readonly createdAt: number;
	/** 这一次的原定时间。 */
	readonly due: number;
	/** 到点了、正在送出（deliver 那一步还没做完）。 */
	readonly delivering: boolean;
};

/** 一段给模型的文字。 */
function text(value: string) {
	return [{ type: "text" as const, text: value }];
}

/** 检查并整理内容：去掉首尾空白，换行保留；不能是空的，最多 CONTENT_LIMIT 个字（按码点数）。 */
function checkedContent(content: string): string {
	const trimmed = content.trim();
	if (trimmed === "") throw new Error("content 是空的：写明到点时要做什么");
	const count = [...trimmed].length;
	if (count > CONTENT_LIMIT) {
		throw new Error(`content 最多 ${CONTENT_LIMIT} 个字，这次有 ${count} 个；写得简短一些`);
	}
	return trimmed;
}

/**
 * 一条任务记录还在等时（6.4：不是终态、不在结束途中、没有被标中止），复制出列出和取消要用的字段；否则为 undefined。
 * 要在读到记录的那次提交里调用：提交结束以后不能再读记录里的对象。
 */
function liveSchedule(record: TaskRecord<JsonValue, JsonValue, JsonValue>): LiveSchedule | undefined {
	const { state } = record;
	if (record.kind !== SCHEDULE_KIND || record.abortRequested) return undefined;
	if (state.status === "terminal" || state.status === "completing") return undefined;
	const input = record.input as unknown as ScheduleInput;
	const checkpoint = state.checkpoint as unknown as ScheduleCheckpoint;
	return {
		id: record.id,
		conversationId: record.conversationId,
		cron: input.cron,
		recurring: input.recurring,
		content: input.content,
		createdAt: input.createdAt,
		due: checkpoint.due,
		delivering: state.status !== "sleeping" && checkpoint.phase === "deliver",
	};
}

/**
 * 在一次只读提交里扫出所有对话里还在等的定时任务。已经结束的任务记录一直留着，所以要筛掉。
 * 工具的列出、上限和取消用它，/tasks（server/tasks.ts）也用它。
 */
export async function liveSchedules(tx: Tx): Promise<LiveSchedule[]> {
	const found: LiveSchedule[] = [];
	let cursor: Parameters<Tx["scanTasks"]>[2];
	do {
		const page = await tx.scanTasks({ kind: SCHEDULE_KIND, abortRequested: false }, PAGE_SIZE, cursor);
		for (const record of page.items) {
			const item = liveSchedule(record);
			if (item !== undefined) found.push(item);
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return found;
}

/** 括号里的说明：（本对话；周期 0 9 * * *）或（对话 12；只一次）。 */
function scheduleMeta(item: LiveSchedule, current: ConversationId): string {
	const scope = item.conversationId === current ? "本对话" : `对话 ${item.conversationId}`;
	return `（${scope}；${item.recurring ? `周期 ${item.cron}` : "只一次"}）`;
}

/** 列出、取消时内容的写法：空白（包括换行）合成一个空格，超过 SUMMARY_LIMIT 个字截断，加"…"。 */
function summary(content: string): string {
	const chars = [...content.replace(/\s+/gu, " ")];
	return chars.length > SUMMARY_LIMIT ? `${chars.slice(0, SUMMARY_LIMIT).join("")}…` : chars.join("");
}

/** 建（create）的参数。 */
type CreateArgs = { readonly cron?: string; readonly content?: string; readonly recurring?: boolean };

/**
 * 建一个定时任务（6.3）：依次检查内容、cron（算出下一次和之后两次），取来源条目，再在一次提交里检查上限、检查是否已中止、
 * 建一个属于这个对话的后台任务（background：对话的 Esc、空闲等待和级联中止都碰不到它；在工具里建，不带 abandonOnRestart）。
 * 结果写出算出来的时间，带年份和星期；下一次离现在超过 FAR_DAYS 天时多提醒一句。
 */
async function create(args: CreateArgs, api: ToolExecutionApi, context: Context, task: ScheduleTask, timeZone: string) {
	if (args.cron === undefined || args.content === undefined) throw new Error(SCHEDULE_USAGE.create);
	const content = checkedContent(args.content);
	const now = api.now();
	const { pattern, runs } = checkCron(args.cron, timeZone, now, 3);
	const recurring = args.recurring ?? true;
	const entryId = await latestUserEntry(api, context);
	const [first, ...later] = runs as [number, ...number[]];
	const input: ScheduleInput = {
		conversationId: api.conversationId,
		cron: pattern,
		recurring,
		content,
		firstDue: first,
		createdAt: now,
		...(entryId === undefined ? {} : { entryId }),
	};
	// 数数量和建任务在同一次提交里（全仓审阅第 9 项）：分开提交的话，两个对话同时建，都能看见最后一个名额。后台命令也这样。
	const taskId = await api.commit(async (tx) => {
		const live = await liveSchedules(tx);
		if (live.length >= SCHEDULE_LIMIT) {
			throw new Error(`定时任务最多 ${SCHEDULE_LIMIT} 个，现在已经有 ${live.length} 个；先用 list 看看，取消不用的`);
		}
		if (context.abortSignal?.aborted) throw new Error("已中止");
		return tx.createTask(task, input, { ownership: { kind: "conversation" }, background: true });
	}, context);
	const id = scheduleLabel(taskId);
	const at = (time: number) => dateTimeText(time, timeZone);
	const then = later.length === 0 ? "" : `，之后 ${later.map(at).join("、")}`;
	const lines = [
		recurring
			? `设好了 ${id}（周期，${pattern}）：下次 ${at(first)}${then}。`
			: `设好了 ${id}（只一次）：${at(first)}。`,
	];
	const days = Math.floor((first - now) / DAY);
	if (days > FAR_DAYS) {
		lines.push(`下次离现在 ${days} 天。cron 没有年份，刚过去的时间会算成明年；不是你要的，就取消重建。`);
	}
	return {
		output: text(lines.join("\n")),
		details: { action: "create" as const, id, recurring, cron: pattern, next: first, content },
	};
}

/** 列出（list）所有对话里还在等的定时任务，按这一次的时间排，最早的在前（6.3）。 */
async function list(api: ToolExecutionApi, context: Context, timeZone: string) {
	const live = await api.commit((tx) => liveSchedules(tx), context);
	if (live.length === 0) return { output: text("现在没有定时任务。"), details: { action: "list" as const, count: 0 } };
	live.sort((a, b) => a.due - b.due || a.id - b.id);
	const lines = live.map((item) => {
		const when = item.delivering ? "到点了，正在送出" : `下次 ${dateTimeText(item.due, timeZone)}`;
		const created = minuteText(item.createdAt, timeZone);
		return `- ${scheduleLabel(item.id)}${scheduleMeta(item, api.conversationId)}${when}：${summary(item.content)}（设于 ${created}）`;
	});
	return {
		output: text([`共 ${live.length} 个定时任务：`, ...lines].join("\n")),
		details: { action: "list" as const, count: live.length },
	};
}

/**
 * 取消（cancel）一个定时任务，任何对话的都可以（6.3）。id 写成 s5200，也收 5200。不是还在等的定时任务时出错；
 * 经 Harness.abortTask() 取消，任务的 abort 以 aborted 结束它。查过以后、取消之前恰好响完的，同样出错。
 */
async function cancel(id: string | undefined, api: ToolExecutionApi, context: Context, abortTask: AbortTask) {
	if (id === undefined) throw new Error(SCHEDULE_USAGE.cancel);
	const given = id.trim();
	const match = /^s?(\d{1,15})$/iu.exec(given);
	const label = match === null ? given : `s${match[1]}`;
	const notFound = () => new Error(`找不到还在等的定时任务 ${label}，可能已经响完或者取消了；用 list 看看`);
	if (match === null) throw notFound();
	const taskId = Number(match[1]) as TaskId;
	const item = await api.commit(async (tx) => {
		const record = await tx.task(taskId);
		return record === undefined ? undefined : liveSchedule(record);
	}, context);
	if (item === undefined) throw notFound();
	if (context.abortSignal?.aborted) throw new Error("已中止");
	if ((await abortTask(taskId, context)) === "terminal") throw notFound();
	return {
		output: text(`取消了 ${label}${scheduleMeta(item, api.conversationId)}：${summary(item.content)}`),
		details: {
			action: "cancel" as const,
			id: label,
			recurring: item.recurring,
			cron: item.cron,
			content: item.content,
		},
	};
}

/**
 * 建 schedule 工具（6.3）。按顺序执行，和 note 一样；不声明可以重跑：后端在调用中途退出后不重跑，模型得到"被中断"。
 * task 是定时任务的定义（建任务要用），timeZone 是后端的系统时区，abortTask 用来取消。
 */
export function createScheduleTool(task: ScheduleTask, timeZone: string, abortTask: AbortTask) {
	return defineTool({
		name: "schedule",
		description: SCHEDULE_DESCRIPTION,
		parameters: obj(
			{
				action: oneOf(["create", "list", "cancel"], {
					description:
						"create: schedule a new task; list: list the scheduled tasks of all conversations; cancel: cancel one",
				}),
				cron: opt(
					str({
						description:
							"For create: 5-field cron (minute hour day-of-month month day-of-week) in the user's time zone, such as 0 9 * * *",
					}),
				),
				content: opt(
					str({
						description: `For create: what to do at that time, standing on its own, at most ${CONTENT_LIMIT} characters`,
					}),
				),
				recurring: opt(
					bool({
						description:
							"For create: true (default) to run every time the cron matches; false to run once, at the next match",
					}),
				),
				id: opt(str({ description: "For cancel: the scheduled task ID, such as s5200" })),
			},
			{ open: true },
		),
		executionMode: "sequential",
		execute: async (args, api, context) => {
			if (args.action === "create") return create(args, api, context, task, timeZone);
			if (args.action === "list") return list(api, context, timeZone);
			return cancel(args.id, api, context, abortTask);
		},
	});
}
