// 派活（阶段文档 C-1 的 6.4）：取开发者在 Router 里说的原话，拼成放进 worker 的消息（原话、备注、提示）；
// 派活任务 tga.dispatch 把消息放进 worker、拿着回执等。放消息的写法照送信任务（relay.ts）。
import type { Context } from "@earendil-works/chord";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import {
	type ConversationId,
	defineTask,
	type EntryId,
	type EntryRecord,
	LiveDoc,
	type RunningTask,
	type TaskRuntime,
	type Tx,
	type UserInput,
} from "@earendil-works/pi-durable";
import { DISPATCH_PREFIX } from "../header-line.ts";
import { ROUTER_ID } from "./worker.ts";

/** 派活任务的种类。 */
export const DISPATCH_KIND = "tga.dispatch";
/** previous 最多带几句。 */
export const PREVIOUS_LIMIT = 5;
/** 备注每栏最多几个字（按码点数）。 */
export const NOTE_LIMIT = 50;
/** 读 Router 的条目时每页几条。 */
const PAGE_SIZE = 50;

/** 备注的第一行。 */
export const NOTES_HEAD = "（Router 的备注，不是用户说的；和用户的话不一致时以用户的话为准）";
/** 提示那一行的开头，后面紧跟条目编号。 */
const HINT_START = "（经 Router 转来；原话在条目 ";
/** 提示那一行在条目编号后面的部分。 */
const HINT_END = "，要看用户前面还说了什么，用 recall 看前后文。如果这明显不是你这一块的事，不要照做，直接说明）";
/** 备注里两栏的开头。 */
const SCOPE_LABEL = "范围：";
const BACKGROUND_LABEL = "背景：";

/** Router 的两栏备注，都已经去掉首尾空白、检查过长度；没写的栏是 undefined。 */
export type Notes = { readonly scope?: string; readonly background?: string };

/** 要带给 worker 的一句话：它在 Router 对话里的条目编号和原样的内容。 */
export type Carried = { readonly entryId: number; readonly content: UserInput };

/** 提示那一行：条目 N 是带过去的最后一句在 Router 对话里的条目编号。 */
function hintLine(entryId: number): string {
	return `${HINT_START}${entryId}${HINT_END}`;
}

/** 原话后面的几行：有备注时先写备注（第一行说明，再每栏一行），最后是提示。 */
function tailLines(lastEntry: number, notes: Notes): string {
	const lines: string[] = [];
	if (notes.scope !== undefined || notes.background !== undefined) {
		lines.push(NOTES_HEAD);
		if (notes.scope !== undefined) lines.push(`${SCOPE_LABEL}${notes.scope}`);
		if (notes.background !== undefined) lines.push(`${BACKGROUND_LABEL}${notes.background}`);
	}
	lines.push(hintLine(lastEntry));
	return lines.join("\n");
}

/**
 * 放进 worker 的消息（6.4）：几句原话按先后、之间空一行，后面空一行接备注和提示。原话原样带：都是文字时拼成一段文字；
 * 有图片时拼成内容列表，图片照原样放在它那句话里。carried 不能是空的。
 */
export function dispatchContent(carried: readonly Carried[], notes: Notes): UserInput {
	const last = carried.at(-1);
	if (last === undefined) throw new Error("没有要带给 worker 的话");
	const tail = tailLines(last.entryId, notes);
	const texts = carried.map((item) => item.content);
	if (texts.every((content) => typeof content === "string")) return [...texts, tail].join("\n\n");
	const blocks: (TextContent | ImageContent)[] = [];
	for (const [index, content] of texts.entries()) {
		if (index > 0) blocks.push({ type: "text", text: "\n\n" });
		if (typeof content === "string") blocks.push({ type: "text", text: content });
		else blocks.push(...content);
	}
	blocks.push({ type: "text", text: `\n\n${tail}` });
	return blocks;
}

/** 条目里的用户消息内容；不是用户消息时为 undefined。 */
function userContent(entry: EntryRecord): UserInput | undefined {
	const message = entry.model?.[0];
	return entry.kind === "pi.user" && message?.role === "user" ? message.content : undefined;
}

/**
 * 读出要带给 worker 的话（6.4），在 Router 的一次提交里调用，只读：
 * - 这一轮的输入：Router 这一轮（pi.live.run）第一条放进去的条目往后的 pi.user，就是开发者的这一句
 *   （发给 #1 的话一律排队，每轮正好一句，6.1）。拿不到这一轮的第一条时（正常不会发生），取最近的一条 pi.user；
 * - previous 是 N 时，再往前取 N 条 pi.user，排在前面。
 * Router 对话里的 pi.user 都是开发者说的：worker 的回报是另外几种条目（6.5）。一句都没有时出错。
 */
export async function carriedMessages(tx: Tx, previous: number): Promise<Carried[]> {
	const run = (await tx.doc(LiveDoc, ROUTER_ID)).run;
	let current: Carried[] = [];
	if (run?.first !== undefined) {
		let cursor: Parameters<Tx["scanEntries"]>[2];
		do {
			const page = await tx.scanEntries(
				{ conversationId: ROUTER_ID, minEntryId: run.first, order: "ascending" },
				PAGE_SIZE,
				cursor,
			);
			for (const entry of page.items) {
				const content = userContent(entry);
				if (content !== undefined) current.push({ entryId: entry.id, content });
			}
			cursor = page.next;
		} while (cursor !== undefined);
	}
	if (current.length === 0) current = await userMessagesBefore(tx, undefined, 1);
	const first = current[0];
	if (first === undefined) throw new Error("Router 的对话里找不到用户说的话，没有可以转给 worker 的");
	return [...(await userMessagesBefore(tx, first.entryId, previous)), ...current];
}

/** Router 对话里 before 之前（不给时从最新的往前）最近的 count 条 pi.user，按先后排。 */
async function userMessagesBefore(tx: Tx, before: number | undefined, count: number): Promise<Carried[]> {
	const found: Carried[] = [];
	if (count === 0) return found;
	let cursor: Parameters<Tx["scanEntries"]>[2];
	do {
		const query =
			before === undefined
				? { conversationId: ROUTER_ID, order: "descending" as const }
				: { conversationId: ROUTER_ID, maxEntryId: (before - 1) as EntryId, order: "descending" as const };
		const page = await tx.scanEntries(query, PAGE_SIZE, cursor);
		for (const entry of page.items) {
			const content = userContent(entry);
			if (content === undefined) continue;
			found.push({ entryId: entry.id, content });
			if (found.length === count) return found.reverse();
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return found.reverse();
}

/** 派活任务的输入，建好以后不变：送去的 worker、拼好的消息。 */
export type DispatchInput = { readonly target: number; readonly content: UserInput };

type DispatchCheckpoint = { readonly phase: "deliver" };
type DispatchRuntime = TaskRuntime<DispatchInput, DispatchCheckpoint, null, object>;

/**
 * deliver：往 worker 放消息（whenBusy 是 steer：正忙时在当前这一步做完以后并进去），拿着回执等到它被结算，然后结束。
 * 请求编号 dispatch:<任务编号>：后端重启以后从头重跑，用同一个编号拿回原来的那条接着等，不会放两遍（第 1 步核实）。
 * 回执没答成时往 Router 写一条是第 3 步（6.5）。worker 不在了（正常不会发生）时后台报告里记一行，直接结束。
 */
async function deliver(
	task: RunningTask<DispatchInput, DispatchCheckpoint, null>,
	runtime: DispatchRuntime,
	context: Context,
): Promise<void> {
	const { target, content } = task.input;
	const handle = await runtime.conversation(target as ConversationId, context);
	if (handle === undefined) {
		runtime.report(new Error(`派活任务 ${runtime.taskId} 要送去的 worker ${target} 不存在`));
	} else {
		const submission = await handle.submit(
			{ type: "input", content, whenBusy: "steer", requestId: `${DISPATCH_PREFIX}${runtime.taskId}` },
			context,
		);
		await submission.wait(context);
	}
	if (context.abortSignal?.aborted) throw new Error("已中止");
	await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
}

/**
 * 派活任务 tga.dispatch（6.4）：由工具 worker 在建对话、改标题的同一次提交里建，属于 #1、标成后台（Router 的 Esc、
 * 空闲等待碰不到它）。被中止（Harness.abortTask()；TGA 自己不这样做）时直接以 aborted 结束，放进去的消息照样留在 worker 里。
 */
export const dispatchTask = defineTask<DispatchInput, DispatchCheckpoint, null>({
	name: DISPATCH_KIND,
	version: 1,
	initial: () => ({ phase: "deliver" }),
	phases: { deliver },
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});
