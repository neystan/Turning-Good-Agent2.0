// 测试用：从 pi-durable 的对话视图里读出要检查的内容。
import type { ConversationView, EntryRecord, TranscriptView } from "@earendil-works/pi-durable";

type Block = { type: string; text?: string };
type MessageJson = { role: string; content: string | Block[]; stopReason?: string };

/** 一条消息里的文字。 */
export function messageText(message: { content: unknown }): string {
	const { content } = message as MessageJson;
	if (typeof content === "string") return content;
	return content.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("");
}

/** 条目对应的模型消息（pi.user、pi.assistant 各有一条）。 */
function entryMessage(entry: EntryRecord): MessageJson {
	return entry.model?.[0] as unknown as MessageJson;
}

/** 某一种条目，按顺序。 */
export function entriesOf(view: ConversationView | undefined, kind: string): EntryRecord[] {
	return view?.entries.filter((entry) => entry.kind === kind) ?? [];
}

/** 用户消息的文字，按顺序。 */
export function userTexts(view: ConversationView | undefined): string[] {
	return entriesOf(view, "pi.user").map((entry) => messageText(entryMessage(entry)));
}

/** 回答的文字和结束原因，按顺序。 */
export function answers(view: ConversationView | undefined): { text: string; stopReason?: string }[] {
	return entriesOf(view, "pi.assistant").map((entry) => {
		const message = entryMessage(entry);
		return { text: messageText(message), stopReason: message.stopReason };
	});
}

/** 工具调用的结果：工具名、是否出错和文字，按顺序。 */
export function toolResults(view: ConversationView | undefined): { name: string; isError: boolean; text: string }[] {
	return entriesOf(view, "pi.tool-result").map((entry) => {
		const message = entry.model?.[0] as unknown as MessageJson & { toolName: string; isError: boolean };
		return { name: message.toolName, isError: message.isError, text: messageText(message) };
	});
}

/** pi.live 文档：正在进行的 run、正在生成的回答，以及这一轮的工具调用（按调用顺序）。 */
export function live(view: ConversationView | undefined): {
	run?: { taskId: number; inputs: number[] };
	generation?: { message?: MessageJson };
	tools?: { callId: string; name: string; status: "pending" | "running" | "done"; output?: string }[];
} {
	return (view?.docs["pi.live"] ?? {}) as ReturnType<typeof live>;
}

/** 正在生成、还没写成正式条目的回答文字；没有时为空字符串。 */
export function liveText(view: ConversationView | undefined): string {
	const message = live(view).generation?.message;
	return message === undefined ? "" : messageText(message);
}

/** 对话是否空闲：没有正在进行的 run。 */
export function isIdle(view: ConversationView | undefined): boolean {
	return view !== undefined && live(view).run === undefined;
}

/** 收件箱里排队的提交编号。 */
export function inboxIds(view: ConversationView | undefined): number[] {
	const inbox = view?.docs["pi.inbox"] as { items?: { id: number }[] } | undefined;
	return inbox?.items?.map((item) => item.id) ?? [];
}

/** 把 ConversationTranscript 给出的视图（CLI 的连接层用它）换成 watch 视图的形状，全部条目放进 entries，好用上面的函数检查。 */
export function flatten(view: TranscriptView | undefined): ConversationView | undefined {
	if (view === undefined) return undefined;
	const entries = view.items.flatMap((item) => (item.kind === "entry" ? [item.entry] : []));
	return { conversation: view.conversation, docs: view.docs, entries };
}
