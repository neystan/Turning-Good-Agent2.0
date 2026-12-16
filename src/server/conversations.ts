// 列出对话：在一次只读提交里，读出每个对话的标题、最近活动时间和是否在回答，按最近活动排序。
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { UserMessage } from "@earendil-works/pi-ai";
import {
	type ConversationId,
	type Cursor,
	type EntryRecord,
	type Harness,
	LiveDoc,
	type Tx,
} from "@earendil-works/pi-durable";
import type { ConversationSummary } from "../protocol/messages.ts";
import { withoutDispatchTail } from "./header-line.ts";

/** 标题最多多少个字。 */
const TITLE_MAX_CHARS = 50;
/** 分页读取时每页读多少条。 */
const PAGE_SIZE = 50;

/**
 * 读出所有对话的摘要，最近有消息的在前；还没有消息的对话按对话编号排，所以新建的空对话也排在前面。
 * 编号由 pi-durable 的全局计数器分配，越大越新，所以按"最近一条消息的条目编号"排，就是按最近活动排。
 * 有归属的对话（子 agent 的子对话，B-7 的 6.8）不列：它们是派它的对话的一部分，/switch 照样能切过去。
 * 整个读取在一次提交里完成，看到的是同一时刻的状态；提交里只读不写，不会写入存储。
 */
export function listConversations(harness: Harness): Promise<ConversationSummary[]> {
	return harness.commit(async (tx) => {
		const rows: { summary: ConversationSummary; order: number }[] = [];
		let cursor: Cursor | undefined;
		do {
			const page = await tx.scanConversations({}, PAGE_SIZE, cursor);
			for (const record of page.items) {
				if (record.owner === undefined) rows.push(await summarizeConversation(tx, record.id));
			}
			cursor = page.next;
		} while (cursor !== undefined);
		rows.sort((a, b) => b.order - a.order);
		return rows.map((row) => row.summary);
	}, BACKGROUND_CONTEXT);
}

/**
 * 一个对话的摘要，以及排序用的编号：最近一条消息的条目编号，还没有消息时用对话编号（越大越新）。
 * /list 和 /tasks 的组头（server/tasks.ts）都用它，所以两处的标题和先后一样。要在一次提交里调用，只读。
 */
export async function summarizeConversation(
	tx: Tx,
	conversationId: ConversationId,
): Promise<{ summary: ConversationSummary; order: number }> {
	// 每个对话建好时都有 pi.live（pi-durable 的创建钩子建的），这里只是读，不会新建或修改它。
	const live = await tx.doc(LiveDoc, conversationId);
	const firstUser = await findEntry(tx, conversationId, "ascending", (entry) => entry.kind === "pi.user");
	const latest = await findEntry(tx, conversationId, "descending", isMessage);
	const message = firstUser?.model?.[0];
	const summary: ConversationSummary = {
		conversationId,
		title: message?.role === "user" ? titleOf(message.content) : "",
		busy: live.run !== undefined,
	};
	const timestamp = latest?.model?.[0]?.timestamp;
	if (timestamp !== undefined) summary.lastActivity = timestamp;
	return { summary, order: latest?.id ?? conversationId };
}

/** 是不是一条消息：用户消息或回答。 */
function isMessage(entry: EntryRecord): boolean {
	return entry.kind === "pi.user" || entry.kind === "pi.assistant";
}

/** 按 order 的方向逐页查找第一条满足 match 的条目；找不到时返回 undefined。 */
async function findEntry(
	tx: Tx,
	conversationId: ConversationId,
	order: "ascending" | "descending",
	match: (entry: EntryRecord) => boolean,
): Promise<EntryRecord | undefined> {
	let cursor: Cursor | undefined;
	do {
		const page = await tx.scanEntries({ conversationId, order }, PAGE_SIZE, cursor);
		const found = page.items.find(match);
		if (found !== undefined) return found;
		cursor = page.next;
	} while (cursor !== undefined);
	return undefined;
}

/**
 * 标题：用户消息的文字，图片记作"[图片]"；Router 派来的消息先去掉末尾的备注和提示（阶段文档 C-2 的 6.2），
 * 只留开发者的原话；连续的空白（包括换行）合成一个空格，去掉首尾空白；超过 50 个字时截成 50 个字并加"…"。
 * 按码点数字，不会把汉字或表情从中间截断。
 */
export function titleOf(content: UserMessage["content"]): string {
	const text = withoutDispatchTail(
		typeof content === "string"
			? content
			: content.map((block) => (block.type === "text" ? block.text : "[图片]")).join(""),
	);
	const chars = Array.from(text.replace(/\s+/g, " ").trim());
	return chars.length > TITLE_MAX_CHARS ? `${chars.slice(0, TITLE_MAX_CHARS).join("")}…` : chars.join("");
}
