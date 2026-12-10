// 认出 pi-durable 的压缩摘要：它以一条用户消息的形式出现在发给模型的消息里，加时间标记、附上笔记时都要跳过它。
import type { Message } from "@earendil-works/pi-ai";

/** pi-durable 压缩摘要固定的开头。pi 没有导出它，这里留一份副本，用来认出摘要。 */
export const SUMMARY_OPENING = "The conversation history before this point was compacted into the following summary:";

/** 一条消息是不是压缩摘要：用户消息，文字（或第一段文字）以 SUMMARY_OPENING 开头。 */
export function isCompactionSummary(message: Message): boolean {
	if (message.role !== "user") return false;
	const { content } = message;
	const opening = typeof content === "string" ? content : content[0]?.type === "text" ? content[0].text : "";
	return opening.startsWith(SUMMARY_OPENING);
}
