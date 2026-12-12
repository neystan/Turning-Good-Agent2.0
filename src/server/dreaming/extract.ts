// 第一阶段只读原话。交给下一阶段的是候选、处理范围和用量，不往任何对话里追加消息。
import type { Context } from "@earendil-works/chord";
import type { AssistantMessage, Models, Usage } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { isRetryableAssistantError, retryAssistantCall } from "@earendil-works/pi-ai/utils/retry";
import { type ConversationId, DEFAULT_RETRY_POLICY, type Harness, type ModelRef } from "@earendil-works/pi-durable";
import { arr, compile, int, obj, type Static, str } from "@earendil-works/pi-schema";
import { latestEntries } from "../memory/history.ts";
import { readTgaMd } from "../tga-md.ts";
import { budget, CORRECTION, chunks, INSTRUCTIONS, split } from "./input.ts";
import { type Original, originals, type Range, type ScanSubmissions } from "./source.ts";
import { DreamingDoc } from "./task.ts";

const Proposal = obj({
	content: str({ minLength: 1 }),
	entryIds: arr(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }), { minItems: 1 }),
});
type Proposal = Static<typeof Proposal>;
const validator = compile(obj({ candidates: arr(Proposal) }));

/** 只有程序能补上来源对话和临时编号。 */
export type Candidate = Proposal & { id: string; conversationId: ConversationId };

export type Extraction = {
	model?: ModelRef;
	candidates: Candidate[];
	completed: Range[];
	failures: (Range & { reason: string })[];
	usage: Usage[];
	stopped?: string;
};

type Inputs = { harness: Harness; scan: ScanSubmissions; models: Models; dataDir: string; now: () => number };

/** 整段校验。只接受本次真正发给模型的编号，不能引用同对话其他段落。 */
function parse(response: AssistantMessage, messages: Original[]): Proposal[] | undefined {
	if (response.stopReason !== "stop" || response.content.some((block) => block.type === "toolCall")) return;
	const text = response.content.map((block) => (block.type === "text" ? block.text : "")).join("");
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return;
	}
	if (!validator.check(value)) return;
	const sent = new Set(messages.map((message) => message.entryId));
	for (const proposal of value.candidates) {
		if (!proposal.content.trim() || !proposal.entryIds.every((id) => sent.has(id))) return;
	}
	return value.candidates;
}

/** 先定下所有主对话的截止点，再逐个提取。返回的进度只供调用方使用，未完成的范围始终能重读。 */
export async function extractCandidates(
	{ harness, scan, models, dataDir, now }: Inputs,
	context: Context,
): Promise<Extraction> {
	const result: Extraction = { candidates: [], completed: [], failures: [], usage: [] };
	const state = await harness.snapshot(DreamingDoc, context);
	if (!state?.model) return result;
	result.model = state.model;
	const ranges: Range[] = [];
	for (const { conversationId, latest } of await harness.commit(latestEntries, context)) {
		const after = state.positions[conversationId] ?? 0;
		if (latest > after) ranges.push({ conversationId, after, through: latest });
	}
	if (!ranges.length) return result;
	const model = models.getModel(state.model.provider, state.model.modelId);
	if (!model) {
		result.stopped = "指定的整理模型不可用";
		result.failures = ranges.map((range) => ({ ...range, reason: "指定的整理模型不可用" }));
		return result;
	}
	const tgaMd = await readTgaMd(dataDir);
	const { available, output } = budget(model.contextWindow, model.maxTokens, tgaMd);

	/** 每次尝试都记用量。网络重试由 pi 统一控制，格式纠正只重发原材料和纠正提示。 */
	const request = async (messages: Original[], correct: boolean) => {
		const content = JSON.stringify({ tgaMd, messages });
		return retryAssistantCall(
			async () => {
				context.abortSignal?.throwIfAborted();
				const response = await models.completeSimple(
					model,
					{
						systemPrompt: correct ? INSTRUCTIONS + CORRECTION : INSTRUCTIONS,
						messages: [{ role: "user", content, timestamp: now() }],
					},
					{
						signal: context.abortSignal,
						telemetry: context.telemetry,
						maxTokens: output,
						maxRetries: 0,
						cacheRetention: "none",
					},
				);
				result.usage.push(response.usage);
				return response;
			},
			DEFAULT_RETRY_POLICY,
			context.abortSignal,
		);
	};

	/** 只有格式错误才纠正。截断的结果即使碰巧是合法 JSON 也整段放弃。 */
	const extractPart = async (part: Original[]) => {
		for (const correct of [false, true]) {
			const response = await request(part, correct);
			context.abortSignal?.throwIfAborted();
			if (response.stopReason === "length" || isContextOverflow(response, model.contextWindow)) {
				return { kind: "split" } as const;
			}
			if (response.stopReason === "aborted") return { kind: "stop", reason: "提取被中断" } as const;
			if (response.stopReason === "error") {
				if (isRetryableAssistantError(response)) return { kind: "failed", reason: "模型重试后仍失败" } as const;
				return { kind: "stop", reason: "整理模型请求失败，无法重试" } as const;
			}
			const proposals = parse(response, part);
			if (proposals) return { kind: "ok", proposals } as const;
		}
		return { kind: "failed", reason: "候选格式或来源不合法" } as const;
	};

	for (const range of ranges) {
		if (result.stopped) {
			result.failures.push({ ...range, reason: result.stopped });
			continue;
		}
		const messages = await originals(harness, scan, range, context);
		if (!messages.length) {
			result.completed.push(range);
			continue;
		}
		const parts = chunks(messages, available);
		if (!parts.length) {
			result.failures.push({ ...range, reason: "说明、TGA.md 和最短原文也超出窗口" });
			continue;
		}
		let after = range.after;
		let pending: Proposal[] = [];
		let failure: string | undefined;
		for (let i = 0; i < parts.length; ) {
			const part = parts[i];
			const last = part[part.length - 1].entryId;
			const continues = parts[i + 1]?.[0].entryId === last;
			if (!failure) {
				const response = await extractPart(part);
				if (response.kind === "stop") {
					result.stopped = response.reason;
					result.failures.push({ ...range, after, reason: response.reason });
					break;
				}
				if (response.kind === "split") {
					// 单条已拆过还超限时保留整条，避免模型持续截断时逐字重试。
					const fragment = part.length === 1 && (parts[i - 1]?.at(-1)?.entryId === last || continues);
					const halves = fragment ? undefined : split(part);
					if (halves) {
						parts.splice(i, 1, ...halves);
						continue;
					}
					failure = "模型窗口不足或输出被截断";
				} else if (response.kind === "failed") failure = response.reason;
				else pending.push(...response.proposals);
			}
			i++;
			// 原条目拆开的多段必须一起成功，不能把只提取了一半的条目标成完成。
			if (continues) continue;
			const through = i === parts.length ? range.through : last;
			const segment = { conversationId: range.conversationId, after, through };
			if (failure) result.failures.push({ ...segment, reason: failure });
			else {
				result.completed.push(segment);
				for (const proposal of pending) {
					result.candidates.push({
						...proposal,
						conversationId: range.conversationId,
						id: `c${result.candidates.length + 1}`,
					});
				}
			}
			after = through;
			pending = [];
			failure = undefined;
		}
	}
	return result;
}
