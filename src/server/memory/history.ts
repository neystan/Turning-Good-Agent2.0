// 对话的原话（阶段文档 B-5 的 6.3、6.5）：把 pi-durable 的条目变成全文索引里的对话消息（补索引用，记忆整理也用），
// 以及看前后文时，把一段条目写成给模型看的文字。读条目都在只读的提交里做。
// 只认 worker（阶段文档 C-2 的 6.1、6.2）：Router（#1）不收；Router 派来的消息只取开发者的原话。
import type { UserMessage } from "@earendil-works/pi-ai";
import {
	type ConversationId,
	type Cursor,
	type EntryId,
	type EntryRecord,
	ROOT_CONVERSATION_ID,
	type Tx,
} from "@earendil-works/pi-durable";
import { minuteText } from "../../shared/time-parts.ts";
import { titleOf } from "../conversations.ts";
import { dispatchOrigin, withoutDispatchTail } from "../header-line.ts";
import { charCount } from "./notes.ts";
import type { IndexedMessage } from "./search-index.ts";

/** 补索引时每批读多少条条目（一次只读提交）：第 1 步实测，一批最慢约 80 毫秒。 */
export const BACKFILL_BATCH = 50;

/** 看前后文时，每条消息最多给这么多字（按码点数），超过的截断并注明。 */
const MESSAGE_LIMIT = 3000;

/** 看前后文时，所有消息加起来最多这么多字（按码点数）：前后各 20 条长消息可能有十几万字，会占掉大半个上下文。 */
const STRETCH_LIMIT = 20_000;

/** 在一次只读提交里读东西：后台补索引用 Harness.commit，工具里用 ToolExecutionApi.commit。 */
export type ReadCommit = <T>(read: (tx: Tx) => Promise<T>) => Promise<T>;

/** 一条消息条目里要用的部分：谁说的、时间、文字、调用的工具。 */
type MessageParts = {
	readonly role: "user" | "assistant";
	readonly time: number;
	readonly text: string;
	readonly tools: readonly string[];
};

/**
 * 条目里的消息：用户消息（pi.user）的文字块，图片不算；回答（pi.assistant）的文字块和调用的工具名，思考不算。
 * 其他条目（工具结果、系统提示、压缩摘要等）为 undefined。收进来的是原始记录：没有时间标记，也没有附上的笔记。
 * Router 派来的消息去掉末尾的备注和提示，只留开发者的原话（C-2 的 6.2）：对话的索引、记忆整理、看前后文都经这里，
 * 所以三处一致；worker 自己的上下文不经这里，它收到的那条消息原样不变。
 */
function messageParts(entry: EntryRecord): MessageParts | undefined {
	const message = entry.model?.[0];
	if (entry.kind === "pi.user" && message?.role === "user") {
		const text = withoutDispatchTail(joinedText(message.content));
		return { role: "user", time: message.timestamp, text, tools: [] };
	}
	if (entry.kind === "pi.assistant" && message?.role === "assistant") {
		const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
		const tools = message.content.flatMap((block) => (block.type === "toolCall" ? [block.name] : []));
		return { role: "assistant", time: message.timestamp, text, tools };
	}
	return undefined;
}

/** 用户消息里的文字块按顺序连起来，块与块之间隔一个换行，图片不算；什么都不去掉。 */
function joinedText(content: UserMessage["content"]): string {
	return typeof content === "string"
		? content
		: content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

/**
 * Router 派来的消息在 Router 对话里的条目编号（header-line.ts 的 dispatchOrigin()，阶段文档 C-2 的 6.3）；不是用户消息、
 * 不是派来的消息时为 undefined。记忆整理用它认出同一句话在几个 worker 里的几份。
 */
export function dispatchOriginOf(entry: EntryRecord): number | undefined {
	const message = entry.model?.[0];
	if (entry.kind !== "pi.user" || message?.role !== "user") return undefined;
	return dispatchOrigin(joinedText(message.content));
}

/** 收进索引的一条对话消息；没有文字的（只调用了工具的回答、只有图片的消息）和不是消息的条目为 undefined。 */
export function indexedMessage(entry: EntryRecord): IndexedMessage | undefined {
	const parts = messageParts(entry);
	if (parts === undefined || parts.text.trim() === "") return undefined;
	return {
		entryId: entry.id,
		conversationId: entry.conversationId,
		role: parts.role,
		time: parts.time,
		content: parts.text,
	};
}

/** 一条用户消息条目做标题（和 /list 一样，titleOf()）；不是用户消息时为 undefined。 */
export function entryTitle(entry: EntryRecord): string | undefined {
	const message = entry.model?.[0];
	return entry.kind === "pi.user" && message?.role === "user" ? titleOf(message.content) : undefined;
}

/**
 * 所有 worker 的编号和各自最新的条目编号（还没有条目时为 0），分页读，在调用方的一次只读提交里读完。对话的索引、
 * 记忆整理每一轮的范围、首次选整理模型时记下的末尾都按它。两种对话不收：有归属的对话（子 agent 的子对话，B-7 的 6.8），
 * 子 agent 的回答已经送回主对话，在主对话里搜得到；Router（根对话 #1，C-2 的 6.1），开发者的话从 worker 收到的那份读，
 * 免得同一句读两遍，Router 自己的话和回报记号不进记忆。
 */
export async function latestEntries(tx: Tx): Promise<{ conversationId: ConversationId; latest: number }[]> {
	const found: { conversationId: ConversationId; latest: number }[] = [];
	let cursor: Cursor | undefined;
	do {
		const page = await tx.scanConversations({}, 100, cursor);
		for (const record of page.items) {
			if (record.owner !== undefined || record.id === ROOT_CONVERSATION_ID) continue;
			found.push({ conversationId: record.id, latest: (await tx.latestEntryId(record.id)) ?? 0 });
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return found;
}

/** 一个对话里，从 from 起（不含）按 order 的方向找最多 count 条消息条目（用户消息和回答），分页读。 */
async function nearbyMessages(
	tx: Tx,
	conversationId: ConversationId,
	from: number,
	order: "ascending" | "descending",
	count: number,
): Promise<EntryRecord[]> {
	const found: EntryRecord[] = [];
	if (count <= 0) return found;
	const bound = order === "ascending" ? { minEntryId: (from + 1) as EntryId } : { maxEntryId: (from - 1) as EntryId };
	let cursor: Cursor | undefined;
	do {
		const page = await tx.scanEntries({ conversationId, order, ...bound }, 50, cursor);
		for (const entry of page.items) {
			if (messageParts(entry) === undefined) continue;
			found.push(entry);
			if (found.length >= count) return found;
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return found;
}

/** 一个对话的标题：从头找第一条用户消息；还没有用户消息时为空字符串。 */
async function conversationTitle(tx: Tx, conversationId: ConversationId): Promise<string> {
	let cursor: Cursor | undefined;
	do {
		const page = await tx.scanEntries({ conversationId, order: "ascending" }, 50, cursor);
		for (const entry of page.items) {
			const title = entryTitle(entry);
			if (title !== undefined) return title;
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return "";
}

/** 文字最多 MESSAGE_LIMIT 个字，超过的截断，注明后面还有多少字。 */
function clipped(text: string): string {
	const chars = [...text];
	if (chars.length <= MESSAGE_LIMIT) return text;
	return `${chars.slice(0, MESSAGE_LIMIT).join("")}……（截断了，后面还有 ${chars.length - MESSAGE_LIMIT} 字）`;
}

/**
 * 一条消息写成给模型看的几行：[时间] 用户（条目 N）：文字；回答写"TGA"；只调用了工具的回答写
 * "TGA（条目 N）调用了 web_search、note（结果略）"，有文字又调用了工具的，在文字后面注明。起点那条最后加"←"。
 * 没有文字的用户消息（只发了图片的，包括派来的消息去掉备注和提示以后什么都不剩的）写"（只有图片）"。
 */
function messageLines(entry: EntryRecord, parts: MessageParts, timeZone: string, start: boolean): string {
	const who = parts.role === "user" ? "用户" : "TGA";
	const head = `[${minuteText(parts.time, timeZone)}] ${who}（条目 ${entry.id}）`;
	const tools = parts.tools.join("、");
	let line: string;
	if (parts.role === "user" && parts.text.trim() === "") line = `${head}：（只有图片）`;
	else if (parts.text.trim() === "") line = `${head}调用了 ${tools}（结果略）`;
	else line = `${head}：${clipped(parts.text)}${tools === "" ? "" : `（另外调用了 ${tools}，结果略）`}`;
	return start ? `${line} ←` : line;
}

/** 看前后文的结果：哪个对话、看的是哪一段、给模型的文字。 */
export type HistoryStretch = {
	readonly conversationId: number;
	readonly from: number;
	readonly to: number;
	readonly count: number;
	readonly text: string;
};

/**
 * 对话在结果里写的标题：conversationId 是哪个对话，fallback 是它第一条用户消息的开头。recall 给的是 Router 起的标题
 * （router/worker.ts 的 shownTitle()，阶段文档 C-2 的 6.4）；不给时就用 fallback。在只读提交之外调用。
 */
export type TitleFor = (conversationId: number, fallback: string) => Promise<string>;

/**
 * 看前后文（6.5）：按编号读这个条目，得到它在哪个对话；它不在、或者不是用户消息或回答时出错。
 * 再读那个对话里它前面 before 条、后面 after 条消息（用户消息和回答，工具结果、系统提示等不算），写成：
 * 开头一行"对话 12「标题」，条目 5101 到 5140："，下面每条消息一段，段与段之间空一行。条目在一次只读提交里读完；
 * 标题在提交之后用 titleFor 取（Router 起的标题要用 snapshot() 读，不能在提交里读，C-1 阶段文档 9.2）。
 * 各段加起来超过 STRETCH_LIMIT 字时，从离起点最远的一头少列几条（一样远时先少列前面的），起点那条总是留着，
 * 开头一行写明前面、后面各少列了几条。
 */
export async function readStretch(
	read: ReadCommit,
	entryId: number,
	before: number,
	after: number,
	timeZone: string,
	titleFor: TitleFor = async (_conversationId, fallback) => fallback,
): Promise<HistoryStretch> {
	const found = await read(async (tx) => {
		const entry = await tx.entry(entryId as EntryId);
		if (entry === undefined) throw new Error(`找不到条目 ${entryId}`);
		if (messageParts(entry) === undefined) {
			throw new Error(`条目 ${entryId} 是 ${entry.kind}，不是用户消息或回答；给用户消息或回答的条目编号`);
		}
		const { conversationId } = entry;
		const earlier = await nearbyMessages(tx, conversationId, entryId, "descending", before);
		const later = await nearbyMessages(tx, conversationId, entryId, "ascending", after);
		const stretch = [...earlier.reverse(), entry, ...later];
		const title = await conversationTitle(tx, conversationId);
		const blocks = stretch.map((item) => {
			const parts = messageParts(item);
			return parts === undefined ? "" : messageLines(item, parts, timeZone, item.id === entryId);
		});
		const start = earlier.length;
		let first = 0;
		let last = blocks.length - 1;
		let total = blocks.reduce((sum, block) => sum + charCount(block), 0);
		while (total > STRETCH_LIMIT && (first < start || last > start)) {
			if (start - first >= last - start) total -= charCount(blocks[first++] ?? "");
			else total -= charCount(blocks[last--] ?? "");
		}
		const from = stretch[first]?.id ?? entryId;
		const to = stretch[last]?.id ?? entryId;
		const left = stretch.length - 1 - last;
		const omitted =
			first > 0 || left > 0
				? `（加起来太长，前面少列了 ${first} 条，后面少列了 ${left} 条；要看就从两头的条目接着看前后文）`
				: "";
		return { conversationId, title, from, to, omitted, blocks: blocks.slice(first, last + 1) };
	});
	const { conversationId, from, to, omitted, blocks } = found;
	const title = await titleFor(conversationId, found.title);
	const head = `对话 ${conversationId}「${title}」，条目 ${from} 到 ${to}${omitted}：`;
	return { conversationId, from, to, count: blocks.length, text: [head, ...blocks].join("\n\n") };
}

/**
 * 搜对话的一条结果里的原文片段：从第一个命中的词（不分英文大小写）往前留一点，一共约 length 个字；
 * 前后有删掉的部分时加"…"。一个词也找不到时从开头截。换行换成空格。
 */
export function snippet(content: string, needles: readonly string[], length = 300): string {
	const flat = content.replace(/\s+/gu, " ").trim();
	const lower = flat.toLowerCase();
	let first = -1;
	for (const needle of needles) {
		const at = needle === "" ? -1 : lower.indexOf(needle.toLowerCase());
		if (at !== -1 && (first === -1 || at < first)) first = at;
	}
	const chars = [...flat];
	if (chars.length <= length) return flat;
	// 命中的位置按码点算：indexOf 给的是 UTF-16 的位置，换算一下。
	const startChar = first === -1 ? 0 : Math.max(0, charCount(flat.slice(0, first)) - Math.floor(length / 5));
	const start = Math.min(startChar, chars.length - length);
	const piece = chars.slice(start, start + length).join("");
	return `${start > 0 ? "…" : ""}${piece}${start + length < chars.length ? "…" : ""}`;
}
