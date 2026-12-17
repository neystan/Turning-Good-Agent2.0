// 和 pi-durable 的存储打交道时各功能模块共用的东西：三种"借来的能力"的类型（只读提交、读提交记录、取消任务）、
// 翻页读到底的助手、找正在回答的那条用户消息，以及工具和任务的两样共用写法（结果里的一段文字、被中止时的收尾）。
// 只引 pi-durable 和 chord，不引任何功能模块，谁都可以引它。
import type { Context } from "@earendil-works/chord";
import type {
	Cursor,
	Page,
	RunningTask,
	Storage,
	TaskId,
	TaskRuntime,
	ToolExecutionApi,
	Tx,
} from "@earendil-works/pi-durable";

/** 在一次只读提交里读东西：后台补索引用 Harness.commit，工具里用 ToolExecutionApi.commit。 */
export type ReadCommit = <T>(read: (tx: Tx) => Promise<T>) => Promise<T>;

/** 只借后端已打开的存储读取提交记录，不能写入或关闭存储。 */
export type ScanSubmissions = Storage["scanSubmissions"];

/**
 * 取消一个任务：就是 Harness.abortTask()。工具接口里没有能中止别人的任务的操作，扩展建好时 Harness 还没打开，
 * 所以由 harness.ts 在 Harness 打开以后接上。
 */
export type AbortTask = (id: TaskId, context: Context) => Promise<"marked" | "terminal">;

/** 翻页读时每页读多少条。要全部读完的地方用它；只找最近一两条的地方页可以小一些，各自写明。 */
export const PAGE_SIZE = 100;

/**
 * 翻页读到底，一条一条交出来：fetch 拿上一页给的游标读下一页，第一页没有游标。调用方用 for await 读，
 * 中途 return 或 break 就不再读后面的页。每页开头要做的事（查有没有中止、让出一轮）写在 fetch 里。
 */
export async function* scanAll<T>(fetch: (cursor: Cursor | undefined) => Promise<Page<T, Cursor>>): AsyncGenerator<T> {
	let cursor: Cursor | undefined;
	do {
		const page = await fetch(cursor);
		yield* page.items;
		cursor = page.next;
	} while (cursor !== undefined);
}

/**
 * 这个对话里最近的一条用户消息（就是正在回答的那条）的条目编号：在一次只读提交里从后往前找；没有时为 undefined。
 * 笔记记"是回答哪条消息时写的"、定时任务记"建它时正在回答的那条消息"都用它。要找的就在末尾，每页只读 50 条。
 */
export function latestUserEntry(api: ToolExecutionApi, context: Context): Promise<number | undefined> {
	return api.commit(async (tx) => {
		const query = { conversationId: api.conversationId, order: "descending" as const };
		for await (const entry of scanAll((cursor) => tx.scanEntries(query, 50, cursor))) {
			if (entry.kind === "pi.user") return entry.id;
		}
		return undefined;
	}, context);
}

/** 工具结果里给模型的一段文字（ToolExecutionResult 的 output）。 */
export function textOutput(value: string) {
	return [{ type: "text" as const, text: value }];
}

/**
 * 任务被要求中止以后的收尾（定义里的 abort，pi-durable 在新的一次调用里跑它）：直接以"被中止"结束，不做别的。
 * 后台的几种任务都这样写：abort: commitAborted。
 */
export function commitAborted<I, S extends { phase: string }, R, H extends object>(
	_task: RunningTask<I, S, R>,
	runtime: TaskRuntime<I, S, R, H>,
	context: Context,
): Promise<void> {
	return runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
}
