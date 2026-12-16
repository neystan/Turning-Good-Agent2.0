// 记忆整理只读原始历史。按提交记录识别自动输入，不改日常搜索的索引和可见范围。
import { setImmediate as yieldTurn } from "node:timers/promises";
import type { Context } from "@earendil-works/chord";
import type { ConversationId, Cursor, EntryId, Harness, Storage, Tx } from "@earendil-works/pi-durable";
import { dateTimeText } from "../../shared/time-parts.ts";
import { AUTOMATIC_REQUEST_PREFIXES } from "../header-line.ts";
import { BACKFILL_BATCH, dispatchOriginOf, indexedMessage, latestEntries } from "../memory/history.ts";
import { SYSTEM_TIME_ZONE } from "../schedule/cron.ts";

/** 一段原话的范围，左开右闭。 */
export type Range = { conversationId: ConversationId; after: number; through: number; attempts?: number };

/** 在待重读的范围之后接上新增条目。只合并同一对话尚未单独失败的连续范围。 */
export async function selectRanges(tx: Tx, positions: Record<string, number>, pending: Range[] = []) {
	const ranges = structuredClone(pending);
	const tails = new Map(ranges.map((r) => [r.conversationId, r]));
	for (const { conversationId, latest } of await latestEntries(tx)) {
		const after = positions[conversationId] ?? 0;
		if (latest <= after) continue;
		const tail = tails.get(conversationId);
		if (tail && !tail.attempts && tail.through === after) tail.through = latest;
		else ranges.push({ conversationId, after, through: latest });
	}
	return ranges;
}

/** 给提取模型的一条消息。 */
export type Original = { entryId: number; time: string; role: "user" | "assistant"; text: string };

/** 只借后端已打开的存储读取提交记录，不能写入或关闭存储。 */
export type ScanSubmissions = Storage["scanSubmissions"];

/**
 * 只记本段里自动投递的用户条目编号。排队的输入可能很晚才落到条目里，不能用提交编号提前停止。
 * 不按回答编号过滤，自动任务触发的汇报和普通回答一样保留。
 */
async function automaticEntries(scan: ScanSubmissions, range: Range, context: Context): Promise<Set<number>> {
	const ids = new Set<number>();
	let cursor: Cursor | undefined;
	do {
		context.abortSignal?.throwIfAborted();
		const page = await scan({ conversationId: range.conversationId }, 100, cursor, context);
		for (const input of page.items) {
			if (
				input.type !== "input" ||
				input.entry === undefined ||
				input.entry <= range.after ||
				input.entry > range.through
			)
				continue;
			if (AUTOMATIC_REQUEST_PREFIXES.some((prefix) => input.requestId?.startsWith(prefix))) ids.add(input.entry);
		}
		cursor = page.next;
		if (cursor !== undefined) await yieldTurn();
	} while (cursor !== undefined);
	return ids;
}

/**
 * 一段原话：发给提取模型的消息，以及其中 Router 派来的消息各自来自 Router 的哪一句（条目编号 → Router 里的条目编号，
 * 阶段文档 C-2 的 6.3）。后者不发给模型，提取出候选以后由程序对上。
 */
export type Originals = { messages: Original[]; origins: Map<number, number> };

/**
 * 分页取原始条目。复用搜对话的文字提取，不取图片、思考、工具、摘要和上下文里临时附上的内容；Router 派来的消息只取原话，
 * 另记下它来自 Router 的哪一句。
 */
export async function originals(
	harness: Harness,
	scan: ScanSubmissions,
	range: Range,
	context: Context,
): Promise<Originals> {
	const excluded = await automaticEntries(scan, range, context);
	const query = {
		conversationId: range.conversationId,
		minEntryId: (range.after + 1) as EntryId,
		maxEntryId: range.through as EntryId,
		order: "ascending" as const,
	};
	const messages: Original[] = [];
	const origins = new Map<number, number>();
	let cursor: Cursor | undefined;
	do {
		context.abortSignal?.throwIfAborted();
		const page = await harness.commit((tx) => tx.scanEntries(query, BACKFILL_BATCH, cursor), context);
		for (const entry of page.items) {
			const message = indexedMessage(entry);
			if (!message || (message.role === "user" && excluded.has(entry.id))) continue;
			messages.push({
				entryId: entry.id,
				time: dateTimeText(message.time, SYSTEM_TIME_ZONE),
				role: message.role,
				text: message.content,
			});
			const origin = dispatchOriginOf(entry);
			if (origin !== undefined) origins.set(entry.id, origin);
		}
		cursor = page.next;
		if (cursor !== undefined) await yieldTurn();
	} while (cursor !== undefined);
	return { messages, origins };
}
