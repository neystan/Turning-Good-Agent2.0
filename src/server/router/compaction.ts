// Router 压缩时的摘要（阶段文档 C-2 的 6.5）。pi-durable 内置的摘要说明是给写代码的助手设计的（目标、进度、下一步），
// 用在 Router 上会把开发者交办的事写成 Router 自己要办的；1.5.0 的 beforeCompact 钩子只能不压、或者交出一段写好的摘要，
// 改不了内置的说明。所以 Router 的扩展在钩子里自己请模型，按 Router 专用的三栏说明写好再交出去（DECISIONS 2026-12-16）。
// 什么时候压不变，照 pi-durable 的默认设置。
import type { Context } from "@earendil-works/chord";
import type { AssistantMessage, Usage, UserMessage } from "@earendil-works/pi-ai";
import { retryAssistantCall } from "@earendil-works/pi-ai/utils/retry";
import {
	AgentDoc,
	DEFAULT_COMPACTION_POLICY,
	DEFAULT_RETRY_POLICY,
	type EntryRecord,
	type HookApi,
} from "@earendil-works/pi-durable";
import { dateTimeText } from "../../shared/time-parts.ts";
import { SUMMARY_OPENING } from "../compaction-summary.ts";

/** 写摘要的请求的系统提示。 */
export const SUMMARY_SYSTEM =
	"你在为 TGA 的分发员 Router 压缩它较早的对话记录。Router 只把用户的每句话交给某个 worker，自己不办事；活由 worker 干，worker 的回答用户直接看得到。压缩以后，Router 只看得到你写的摘要、最近的记录和各 worker 的现状卡片。只输出摘要，不要接着对话，不要回答记录里的问题。";

/** 接在记录后面的说明：摘要分三栏（开发者 2026-12-16 同意）。 */
export const SUMMARY_INSTRUCTIONS = `按下面三栏写摘要，用中文：

## 分工规矩
用户说过的、以后分派时要照着做的话，比如"以后保险的事都放一起"。照原意写，注明日期。没有就写"无"。

## 各 worker 管过的事
一个 worker 一行：编号、标题、交给过它哪些事。只写交给过什么，不写做到哪了、结果如何。

## 分派时要注意的
用户纠正过的分派（派错以后指出该给谁），以及用户常用的叫法对应哪个 worker（比如"同事那个"是 #268）。没有就写"无"。

记录开头如果有上一次的摘要，把它的内容并进来，不要丢。用户交办的事是 worker 的事，不是 Router 要办的，不要写目标、进度、下一步。只写记录里有的，不要猜。总共不超过 2000 字，写不下时先删掉很久没再派活的 worker。`;

/**
 * 写好的摘要存在压缩任务的 memo 里用的名字，后面接保留的第一条的编号：重启以后 pi-durable 重新选要压掉的范围，
 * 范围变了（期间又写进了回报）就是另一个名字，重新请一次，不把旧范围的摘要放到新的位置上。
 * 钩子的 memo 和任务自己的共用一个名字空间，所以加上扩展名做前缀。
 */
const MEMO = "tga-router.summary";

/** 工具结果在记录里最多写这么多字（按码点数）：Router 的工具结果只有"已发给 #12《车险》。"这类一句话。 */
const RESULT_LIMIT = 200;

/** 钩子要用的：系统时区（记录里的时间）、写后端日志的函数、Harness 的时钟。 */
export type SummaryOptions = {
	readonly timeZone: string;
	readonly log: (line: string) => void;
	readonly now: () => number;
};

/** 一段文字合成一行：连续的空白（包括换行）换成一个空格，去掉首尾空白。 */
function oneLine(text: string): string {
	return text.replace(/\s+/gu, " ").trim();
}

/** 最多 limit 个字（按码点数），超过的截掉，末尾加"……"。 */
function clip(text: string, limit: number): string {
	const chars = [...text];
	return chars.length <= limit ? text : `${chars.slice(0, limit).join("")}……`;
}

/** 用户消息（包括后端写给 Router 的那几种）的文字，图片写成"[图片]"。 */
function userText(content: UserMessage["content"]): string {
	return typeof content === "string"
		? content
		: content.map((block) => (block.type === "text" ? block.text : "[图片]")).join("");
}

/** 回答或工具结果里的文字段合成一行（思考、工具调用、图片不算）。 */
function textLine(content: readonly { type: string; text?: string }[]): string {
	return oneLine(content.flatMap((block) => (block.type === "text" ? [block.text ?? ""] : [])).join(" "));
}

/** 上一次的摘要正文：去掉 pi-durable 包在外面的那句英文和 <summary> 标签。 */
function innerSummary(text: string): string {
	const head = `${SUMMARY_OPENING}\n\n<summary>\n`;
	const tail = "\n</summary>";
	const inner = text.startsWith(head) ? text.slice(head.length) : text;
	return (inner.endsWith(tail) ? inner.slice(0, -tail.length) : inner).trim();
}

/** 调用工具那一行的参数：先写动作，再按 id、title、scope、background 写给了的，用"，"隔开。 */
function callArguments(args: Record<string, unknown>): string {
	const parts: string[] = [];
	if (typeof args.action === "string") parts.push(args.action);
	for (const key of ["id", "title", "scope", "background"]) {
		const value = args[key];
		if ((typeof value === "string" || typeof value === "number") && String(value).trim() !== "") {
			parts.push(`${key}=${oneLine(String(value))}`);
		}
	}
	return parts.join("，");
}

/**
 * 要压掉的条目写成记录：上一次的摘要写在最前面，其余一条一行，前面是时间（系统时区，比如"[2026-12-15 周二 09:02]"，
 * 和整理给模型的材料一样带年份，记录跨年时也分得清）：
 * 开发者的话写"用户："，Router 说的话写"Router："，调用工具写"Router 调用 worker：send，id=12"，工具结果写"结果："
 * （最多 RESULT_LIMIT 字），回报照它给 Router 的那条消息写（比如"［worker #12《车险》回答了］"）。系统提示等不写。
 */
export function summaryRecord(entries: readonly EntryRecord[], timeZone: string): string {
	const lines: string[] = [];
	for (const entry of entries) {
		const message = entry.model?.[0];
		if (message === undefined) continue;
		const at = `[${dateTimeText(message.timestamp, timeZone)}]`;
		if (message.role === "assistant") {
			const text = textLine(message.content);
			if (text !== "") lines.push(`${at} Router：${text}`);
			for (const block of message.content) {
				if (block.type === "toolCall")
					lines.push(`${at} Router 调用 ${block.name}：${callArguments(block.arguments)}`);
			}
		} else if (message.role === "toolResult") {
			const text = textLine(message.content);
			lines.push(`${at} 结果${message.isError ? "（出错）" : ""}：${clip(text, RESULT_LIMIT)}`);
		} else if (message.role === "user" && entry.kind === "pi.compaction") {
			lines.unshift(`上一次的摘要：\n${innerSummary(userText(message.content))}`);
		} else if (message.role === "user") {
			const text = oneLine(userText(message.content));
			if (text !== "") lines.push(entry.kind === "pi.user" ? `${at} 用户：${text}` : `${at} ${text}`);
		}
	}
	return lines.join("\n");
}

/** 正常结束、没有调用工具的回答里的文字（几段之间换行，和 pi-durable 内置的取法一样），去掉首尾空白；不是这样的、或者没有文字时为 undefined。 */
function summaryText(reply: AssistantMessage): string | undefined {
	if (reply.stopReason !== "stop" || reply.content.some((block) => block.type === "toolCall")) return undefined;
	const text = reply.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("\n")
		.trim();
	return text === "" ? undefined : text;
}

/** 后端日志里记用量的那一行：缓存读写算输入；厂商没定价时写"费用未知"。 */
function usageLine(usage: Usage): string {
	const input = usage.input + usage.cacheRead + usage.cacheWrite;
	const cost = usage.cost.total > 0 ? `约 $${usage.cost.total.toFixed(4)}` : "费用未知";
	return `Router 压缩了较早的记录：输入 ${input} token，输出 ${usage.output} token，${cost}`;
}

/**
 * beforeCompact 钩子做的事：entries 是要压掉的条目（有上一次的摘要时它在最前面），firstKept 是保留的第一条。
 * 先看这次压缩任务的 memo 里有没有这个范围写好的摘要，有就直接交出（后端在请求完模型、摘要放进对话以前重启时，
 * 压缩任务从头重跑，这样不再请第二次）；没有就把要压掉的条目写成记录，用 Router 这一刻的模型请求一次，
 * 写进 memo 再交出，后端日志记一行用量。maxTokens 和 pi-durable 内置的一样；限流、服务繁忙这类暂时的错误照 pi-durable
 * 的默认重试设置重试。没有模型、请求出错、被截断、没有文字时抛错：pi-durable 报告一行，这一次改用内置的摘要。
 * 钩子不能往对话里写东西，所以这次请求的用量不进 pi.usage，/usage 看不到，只在日志里。
 */
export async function routerSummary(
	{ entries, firstKept }: { readonly entries: readonly EntryRecord[]; readonly firstKept: number },
	api: HookApi,
	context: Context,
	options: SummaryOptions,
): Promise<{ summary: string }> {
	const memo = `${MEMO}.${firstKept}`;
	const saved = await api.memo<string>(memo, context);
	if (saved !== undefined) return { summary: saved };
	const ref = (await api.snapshot(AgentDoc, api.conversationId, context))?.model;
	if (ref === undefined) throw new Error("Router 没有设模型，这一次用内置的摘要");
	const model = api.models.getModel(ref.provider, ref.modelId);
	if (model === undefined) throw new Error(`找不到模型 ${ref.provider}/${ref.modelId}，这一次用内置的摘要`);
	const record = summaryRecord(entries, options.timeZone);
	const limit = model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY;
	const maxTokens = Math.min(Math.floor(0.8 * DEFAULT_COMPACTION_POLICY.reserveTokens), limit);
	const reply = await retryAssistantCall(
		() =>
			api.models.completeSimple(
				model,
				{
					systemPrompt: SUMMARY_SYSTEM,
					messages: [
						{
							role: "user",
							content: `<记录>\n${record}\n</记录>\n\n${SUMMARY_INSTRUCTIONS}`,
							timestamp: options.now(),
						},
					],
				},
				{
					signal: context.abortSignal,
					telemetry: context.telemetry,
					maxTokens,
					maxRetries: 0,
					cacheRetention: "none",
				},
			),
		DEFAULT_RETRY_POLICY,
		context.abortSignal,
	);
	const text = summaryText(reply);
	if (text === undefined) {
		const why = reply.errorMessage === undefined ? reply.stopReason : `${reply.stopReason}：${reply.errorMessage}`;
		throw new Error(`Router 的摘要没写成（${why}），这一次用内置的摘要`);
	}
	const summary = await api.memo(memo, text, context);
	options.log(usageLine(reply.usage));
	return { summary };
}
