// 工具 worker（阶段文档 C-1 的 6.3）：Router 唯一的工具，四个动作 new、send、stop、list。说明用英文（和其他工具一样），
// 给模型的结果和出错说明用中文。没有"消息内容"这个参数：带给 worker 的话由程序从 Router 的对话里取（dispatch.ts）。
import type { Context } from "@earendil-works/chord";
import {
	type ConversationId,
	configure,
	defineTool,
	InboxDoc,
	LiveDoc,
	type ToolExecutionApi,
	type ToolExecutionResult,
	type Tx,
} from "@earendil-works/pi-durable";
import { num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { ReadCommit } from "../memory/history.ts";
import { readStatuses, statusLine } from "./cards.ts";
import { carriedMessages, dispatchContent, dispatchTask, NOTE_LIMIT, type Notes, PREVIOUS_LIMIT } from "./dispatch.ts";
import { WORKER_TOOL_DESCRIPTION } from "./prompt.ts";
import {
	DAILY_TITLE,
	dailyId,
	firstMessageTitle,
	isWorker,
	ROUTER_ID,
	storedTitle,
	TITLE_LIMIT,
	WorkerDoc,
	workerLabel,
} from "./worker.ts";

/** 每个动作缺参数时的说明。 */
const USAGE = {
	new: `新建（new）要给 title：这一块事是什么，1 到 ${TITLE_LIMIT} 个字；scope、background、previous 选填`,
	send: "发（send）要给 id：worker 的编号，比如 12；title、scope、background、previous 选填",
	stop: "停（stop）要给 id：worker 的编号，比如 12",
} as const;

/** 派活任务属于 Router、标成后台：Router 的 Esc、空闲等待碰不到它们。 */
const BACKGROUND = { ownership: { kind: "conversation" }, background: true } as const;

/** 工具收到的参数。 */
type WorkerArgs = {
	readonly action: "new" | "send" | "stop" | "list";
	readonly id?: string;
	readonly title?: string;
	readonly scope?: string;
	readonly background?: string;
	readonly previous?: number;
};

/** 一段给模型的文字。 */
function text(value: string) {
	return [{ type: "text" as const, text: value }];
}

/** 字数，按码点数：一个汉字、一个字母都算一个。 */
function charCount(value: string): number {
	return [...value].length;
}

/** 标题：去掉首尾空白，1 到 20 个字。没给时 required 就出错，否则为 undefined。 */
function titleOf(raw: string | undefined, required: boolean): string | undefined {
	if (raw === undefined) {
		if (required) throw new Error(USAGE.new);
		return undefined;
	}
	const title = raw.trim();
	if (title === "") throw new Error(`title 不能是空的：写这一块事是什么，1 到 ${TITLE_LIMIT} 个字`);
	const count = charCount(title);
	if (count > TITLE_LIMIT) throw new Error(`title 最多 ${TITLE_LIMIT} 个字，现在 ${count} 个字，写短一点`);
	return title;
}

/**
 * 标题"日常"留给《日常》（阶段文档 C-1 的 9.7）：new 不能用它，send 不能把别的 worker 改成它。实测里 Router 把零碎的话
 * new 成了第二个、第三个《日常》，只靠说明拦不住。出错时写明《日常》是几号。target 是 send 的对象，new 时为 undefined；
 * 标题不是"日常"时不读文档。
 */
async function checkDailyTitle(
	api: ToolExecutionApi,
	context: Context,
	title: string | undefined,
	target: ConversationId | undefined,
): Promise<void> {
	if (title !== DAILY_TITLE) return;
	const daily = await dailyId(api, context);
	if (daily === undefined || target === daily) return;
	if (target === undefined) {
		throw new Error(`《日常》已经有了，是 #${daily}：零碎的话用 send 发给它；要新开一块事，换一个具体的标题`);
	}
	throw new Error(`标题"日常"留给 #${daily}《日常》，换一个标题`);
}

/** 一栏备注：去掉首尾空白，只有空白时当作没写；超过 50 个字时出错。 */
function noteOf(name: "scope" | "background", raw: string | undefined): string | undefined {
	const value = raw?.trim();
	if (value === undefined || value === "") return undefined;
	const count = charCount(value);
	if (count > NOTE_LIMIT) throw new Error(`${name} 最多 ${NOTE_LIMIT} 个字，现在 ${count} 个字，写短一点`);
	return value;
}

/** 两栏备注。 */
function notesOf(args: WorkerArgs): Notes {
	const scope = noteOf("scope", args.scope);
	const background = noteOf("background", args.background);
	return { ...(scope === undefined ? {} : { scope }), ...(background === undefined ? {} : { background }) };
}

/** previous：0 到 5 的整数，没给时是 0。 */
function previousOf(raw: number | undefined): number {
	if (raw === undefined) return 0;
	if (!Number.isInteger(raw) || raw < 0 || raw > PREVIOUS_LIMIT) {
		throw new Error(`previous 要是 0 到 ${PREVIOUS_LIMIT} 的整数：连同用户前面几句话一起带，默认 0`);
	}
	return raw;
}

/** worker 的编号：12 和 #12 都认。没给时出错（usage 是这个动作的说明）；是 1 时出错。 */
function idOf(raw: string | undefined, usage: string): ConversationId {
	if (raw === undefined) throw new Error(usage);
	const match = /^#?\s*(\d{1,15})$/u.exec(raw.trim());
	if (match === null) throw new Error(`编号 ${raw.trim()} 认不出：写 worker 的编号，比如 12 或 #12`);
	const id = Number(match[1]);
	if (id === ROUTER_ID) throw new Error("#1 是你自己");
	return id as ConversationId;
}

/** 编号不是 worker 时的出错说明。 */
function notWorker(id: number): Error {
	return new Error(`没有 worker #${id}；现有的见最后的卡片，或者用 list 查`);
}

/**
 * 在提交里认出 worker 并读它现在的标题：id 要是一个 worker（6.1），不是时出错。stored 是事先在提交外读的 tga.worker
 * 里的标题，没有时用第一条用户消息的开头。只读，要排在这次提交的第一次写之前。
 */
async function checkedTitle(tx: Tx, id: ConversationId, stored: string | undefined): Promise<string> {
	if (!isWorker(await tx.conversation(id))) throw notWorker(id);
	return stored ?? (await firstMessageTitle(tx, id));
}

/**
 * 新建（6.3）：在一次提交里先读要带过去的话，再建一个没有归属的对话（模型用 Router 这一刻的模型）、写标题、建派活任务；
 * 派活任务把消息放进去（一次提交只能放一条消息，而且要排在建对话之前，9.1）。
 */
async function create(args: WorkerArgs, api: ToolExecutionApi, context: Context): Promise<ToolExecutionResult> {
	const title = titleOf(args.title, true) as string;
	await checkDailyTitle(api, context, title, undefined);
	const notes = notesOf(args);
	const previous = previousOf(args.previous);
	const { model } = await api.agent(context);
	const id = await api.commit(async (tx) => {
		const carried = await carriedMessages(tx, previous);
		if (context.abortSignal?.aborted) throw new Error("已中止");
		const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
		if (model !== undefined) await configure(tx, created.id, { model });
		(await tx.doc(WorkerDoc, created.id)).title = title;
		const content = dispatchContent(carried, notes, { id: created.id, title });
		await tx.createTask(dispatchTask, { target: created.id, content }, BACKGROUND);
		return created.id;
	}, context);
	return { output: text(`已新建 ${workerLabel(id, title)}。`), details: { action: "new", id, title } };
}

/** 发（6.3）：id 要是一个 worker。在一次提交里先读，再改标题（给了 title 而且和原来的不同时）、建派活任务。 */
async function send(args: WorkerArgs, api: ToolExecutionApi, context: Context): Promise<ToolExecutionResult> {
	const id = idOf(args.id, USAGE.send);
	const title = titleOf(args.title, false);
	await checkDailyTitle(api, context, title, id);
	const notes = notesOf(args);
	const previous = previousOf(args.previous);
	const stored = await storedTitle(api, id, context);
	const before = await api.commit(async (tx) => {
		const current = await checkedTitle(tx, id, stored);
		const content = dispatchContent(await carriedMessages(tx, previous), notes, { id, title: title ?? current });
		if (context.abortSignal?.aborted) throw new Error("已中止");
		if (title !== undefined && title !== current) (await tx.doc(WorkerDoc, id)).title = title;
		await tx.createTask(dispatchTask, { target: id, content }, BACKGROUND);
		return current;
	}, context);
	const now = title ?? before;
	const renamed = title !== undefined && title !== before;
	return {
		output: text(`已发给 ${workerLabel(id, now)}。`),
		details: { action: "send", id, title: now, ...(renamed ? { renamedFrom: before } : {}) },
	};
}

/**
 * 停（6.3）：id 要是一个 worker。它正在回答、或者收件箱里排着用户消息时，停下它（Conversation.abort()）：正在做的回答停下，
 * 排着的消息撤掉；它派出去的子 agent 和后台命令不跟着停。都没有时说它现在没在做事。
 */
async function stop(args: WorkerArgs, api: ToolExecutionApi, context: Context): Promise<ToolExecutionResult> {
	const id = idOf(args.id, USAGE.stop);
	const stored = await storedTitle(api, id, context);
	const { title, busy } = await api.commit(async (tx) => {
		const current = await checkedTitle(tx, id, stored);
		const live = await tx.doc(LiveDoc, id);
		const inbox = await tx.doc(InboxDoc, id);
		return { title: current, busy: live.run !== undefined || inbox.items.some((item) => item.mode !== "write") };
	}, context);
	const label = workerLabel(id, title);
	if (!busy) {
		return { output: text(`${label}现在没在做事。`), details: { action: "stop", id, title, stopped: false } };
	}
	const handle = await api.conversation(id, context);
	if (handle === undefined) throw notWorker(id);
	await handle.abort(context);
	return { output: text(`停了 ${label}。`), details: { action: "stop", id, title, stopped: true } };
}

/** 列出（6.3）：所有 worker，每个一行，就是卡片里那一段的第一行，按编号排；读的是调用那一刻的状态。 */
async function list(api: ToolExecutionApi, context: Context, timeZone: string): Promise<ToolExecutionResult> {
	const read: ReadCommit = (work) => api.commit(work, context);
	const statuses = await readStatuses(read, api, context);
	const now = api.now();
	const lines = statuses.map((status) => statusLine(status, now, timeZone));
	return {
		output: text(lines.length === 0 ? "现在没有 worker。" : lines.join("\n")),
		details: { action: "list", count: lines.length },
	};
}

/**
 * 建工具 worker（6.3）。按顺序执行；不声明可以重跑：后端在调用中途退出后不重跑，模型得到"被中断"。
 * 编号给成数字时先转成文字再检查（模型常这样写）。timeZone 是系统时区，list 写时间用。
 */
export function createWorkerTool(timeZone: string) {
	return defineTool({
		name: "worker",
		description: WORKER_TOOL_DESCRIPTION,
		parameters: obj(
			{
				action: oneOf(["new", "send", "stop", "list"], {
					description:
						"new: start a worker and hand it the message; send: hand the message to an existing worker; stop: stop what a worker is doing; list: list every worker",
				}),
				id: opt(str({ description: "For send and stop: the worker ID, such as 12 or #12" })),
				title: opt(
					str({
						description: `For new (required) and send (optional, renames the worker): what this worker's area is, 1 to ${TITLE_LIMIT} characters`,
					}),
				),
				scope: opt(
					str({
						description: `Optional note for new and send: which of several unrelated tasks in the message this worker handles; at most ${NOTE_LIMIT} characters`,
					}),
				),
				background: opt(
					str({
						description: `Optional note for new and send: the earlier thing the message depends on, or the related worker; at most ${NOTE_LIMIT} characters`,
					}),
				),
				previous: opt(
					num({
						description: `For new and send: also hand over the user's N earlier messages to you, 0 to ${PREVIOUS_LIMIT} (default 0)`,
					}),
				),
			},
			{ open: true },
		),
		prepareArguments: (args) => {
			if (typeof args !== "object" || args === null) return args as WorkerArgs;
			const value = args as Record<string, unknown>;
			return (typeof value.id === "number" ? { ...value, id: String(value.id) } : value) as WorkerArgs;
		},
		executionMode: "sequential",
		execute: async (args, api, context) => {
			if (args.action === "new") return create(args, api, context);
			if (args.action === "send") return send(args, api, context);
			if (args.action === "stop") return stop(args, api, context);
			return list(api, context, timeZone);
		},
	});
}
