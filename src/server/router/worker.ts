// worker（阶段文档 C-1 的 6.1、6.4）：除 Router（#1）以外没有归属的对话。这里管 worker 的标题文档 tga.worker、
// Router 上记着《日常》编号的文档 tga.router、认出一个对话是不是 worker，以及后端启动时确保《日常》存在。
import type { Context } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	type ConversationId,
	type ConversationRecord,
	configure,
	type DocumentReader,
	defineDoc,
	type Harness,
	type ModelRef,
	ROOT_CONVERSATION_ID,
	type Tx,
} from "@earendil-works/pi-durable";
import { titleOf } from "../conversations.ts";

/** Router 就是根对话 #1。 */
export const ROUTER_ID = ROOT_CONVERSATION_ID;

/** 标题最多几个字（按码点数）。 */
export const TITLE_LIMIT = 20;
/** 《日常》的标题。 */
export const DAILY_TITLE = "日常";
/** 找第一条用户消息时每页读几条。 */
const PAGE_SIZE = 50;

/** worker 上的文档：Router 起的标题。开发者 /new 建的 worker 没有这个文档。 */
export type WorkerState = { title?: string };

/** worker 的标题文档 tga.worker：Router 新建 worker 时写，send 改名时改。分叉出来的对话不带。 */
export const WorkerDoc = defineDoc<WorkerState>({
	kind: "tga.worker",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => true,
});

/** Router 上的文档：《日常》的编号。 */
export type RouterState = { daily?: number };

/** Router（#1）上的文档 tga.router：后端启动时确保《日常》存在，靠它认出已经建过。 */
export const RouterDoc = defineDoc<RouterState>({
	kind: "tga.router",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => true,
});

/**
 * 《日常》的编号（#1 上的 tga.router）；还没建时为 undefined。读的是已提交的文档，不会新建，所以不能在提交的回调里调用。
 * 卡片给它那一行加标记、工具 worker 不让别的 worker 叫"日常"时用（阶段文档 C-1 的 9.7）。
 */
export async function dailyId(read: DocumentReader, context: Context): Promise<number | undefined> {
	return (await read.snapshot(RouterDoc, ROUTER_ID, context))?.daily;
}

/** 是不是 worker：除 #1 以外没有归属的对话。子 agent 的子对话归它的锚任务，不是 worker。 */
export function isWorker(record: ConversationRecord | undefined): boolean {
	return record !== undefined && record.id !== ROUTER_ID && record.owner === undefined;
}

/** 给 Router 和开发者看的写法：#12《车险》；还没有标题时只写 #12。 */
export function workerLabel(id: number, title: string): string {
	return title === "" ? `#${id}` : `#${id}《${title}》`;
}

/**
 * worker 记着的标题（tga.worker）；没有这个文档时为 undefined。读的是已提交的状态，不会新建文档
 * （提交里的 tx.doc() 遇到没有的文档会建一个），所以不能在提交的回调里调用。
 */
export async function storedTitle(
	read: DocumentReader,
	id: ConversationId,
	context: Context,
): Promise<string | undefined> {
	return (await read.snapshot(WorkerDoc, id, context))?.title;
}

/** /list 和 /tasks 里 Router（#1）的名字（阶段文档 C-1 的 6.8）。 */
const ROUTER_TITLE = "Router";

/**
 * /list 和 /tasks 的组头上对话的标题（6.8）：#1 写"Router"；Router 起过标题的 worker 用 tga.worker 里的；其余的
 * （开发者 /new 建的）用 fallback，就是第一条用户消息的开头（conversations.ts 的 summarizeConversation()）。
 * 读的是已提交的文档，不会新建，所以不能在提交的回调里调用。
 */
export async function shownTitle(
	read: DocumentReader,
	id: ConversationId,
	fallback: string,
	context: Context,
): Promise<string> {
	if (id === ROUTER_ID) return ROUTER_TITLE;
	return (await storedTitle(read, id, context)) ?? fallback;
}

/**
 * 没有记着标题的 worker（开发者 /new 建的）的标题：第一条用户消息的开头（和 /list 一样，titleOf()）；
 * 还没有用户消息时是空字符串。要在一次提交里调用，只读；表的读要排在这次提交的第一次写之前。
 */
export async function firstMessageTitle(tx: Tx, id: ConversationId): Promise<string> {
	let cursor: Parameters<Tx["scanEntries"]>[2];
	do {
		const page = await tx.scanEntries({ conversationId: id, order: "ascending" }, PAGE_SIZE, cursor);
		const first = page.items.find((entry) => entry.kind === "pi.user");
		const message = first?.model?.[0];
		if (message?.role === "user") return titleOf(message.content);
		cursor = page.next;
	} while (cursor !== undefined);
	return "";
}

/** 在任务里读标题要用的：读已提交的文档，再加上只读的提交（回调不返回值，任务的状态不变）。 */
type TitleRuntime = DocumentReader & {
	commit(change: (tx: Tx) => Promise<undefined>, context: Context): Promise<void>;
};

/**
 * 在一个任务里读 worker 现在的标题（派活任务写"没答成"、回报任务用）：tga.worker 里记着的；没有时在一次只读提交里取
 * 第一条用户消息的开头。读的是这一刻的标题，之后改名不改已经写下的。
 */
export async function taskTitle(runtime: TitleRuntime, id: ConversationId, context: Context): Promise<string> {
	const stored = await storedTitle(runtime, id, context);
	if (stored !== undefined) return stored;
	let title = "";
	await runtime.commit(async (tx) => {
		title = await firstMessageTitle(tx, id);
		return undefined;
	}, context);
	return title;
}

/**
 * 确保《日常》存在（6.1）：#1 上的 tga.router 记着它的编号；没有就在同一次提交里建一个没有归属的对话、设模型、
 * 写标题"日常"、记下编号，后端在中间退出也不会建出两个。模型只在建的时候用到，之后《日常》一直用它建时的模型。
 */
export function ensureDaily(harness: Harness, model: ModelRef): Promise<ConversationId> {
	return harness.commit(async (tx) => {
		const doc = await tx.doc(RouterDoc, ROUTER_ID);
		if (doc.daily !== undefined) return doc.daily as ConversationId;
		const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
		await configure(tx, created.id, { model });
		(await tx.doc(WorkerDoc, created.id)).title = DAILY_TITLE;
		doc.daily = created.id;
		return created.id;
	}, BACKGROUND_CONTEXT);
}
