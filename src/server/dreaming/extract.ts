// 第一阶段只读原话。交给下一阶段的是候选、处理范围和用量，不往任何对话里追加消息。
import type { Context } from "@earendil-works/chord";
import type { Models, Usage } from "@earendil-works/pi-ai";
import type { ConversationId, Harness, ModelRef } from "@earendil-works/pi-durable";
import { arr, compile, int, obj, type Static, str } from "@earendil-works/pi-schema";
import { latestEntries } from "../memory/history.ts";
import { readTgaMd } from "../tga-md.ts";
import { budget, CORRECTION, chunks, INSTRUCTIONS, split } from "./input.ts";
import { requestJson } from "./request.ts";
import { type Original, originals, type Range, type ScanSubmissions } from "./source.ts";
import { DreamingDoc } from "./state.ts";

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
	usage: (Usage | undefined)[];
	messages: number;
	stopped?: string;
};

type Inputs = { harness: Harness; scan: ScanSubmissions; models: Models; dataDir: string; now: () => number };

/** 整段校验。只接受本次真正发给模型的编号，不能引用同对话其他段落。 */
function parse(value: unknown, messages: Original[]): Proposal[] | undefined {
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
	selection?: { model: ModelRef; ranges: Range[] },
): Promise<Extraction> {
	const result: Extraction = { candidates: [], completed: [], failures: [], usage: [], messages: 0 };
	const state = selection ? undefined : await harness.snapshot(DreamingDoc, context);
	const ref = selection?.model ?? state?.model;
	if (!ref) return result;
	result.model = ref;
	const ranges = selection?.ranges ?? [];
	if (state)
		for (const { conversationId, latest } of await harness.commit(latestEntries, context)) {
			const after = state.positions[conversationId] ?? 0;
			if (latest > after) ranges.push({ conversationId, after, through: latest });
		}
	if (!ranges.length) return result;
	const model = models.getModel(ref.provider, ref.modelId);
	if (!model) {
		result.stopped = "指定的整理模型不可用";
		result.failures = ranges.map((range) => ({ ...range, reason: "指定的整理模型不可用" }));
		return result;
	}
	let tgaMd: string;
	try {
		tgaMd = await readTgaMd(dataDir);
	} catch {
		result.stopped = "读取 TGA.md 失败";
		result.failures = ranges.map((range) => ({ ...range, reason: "读取 TGA.md 失败" }));
		return result;
	}
	const { available, output } = budget(model.contextWindow, model.maxTokens, tgaMd);

	/** 原话范围和来源校验始终对应这次实际发出的片段。 */
	const extractPart = (part: Original[]) =>
		requestJson(
			{
				models,
				model,
				now,
				usage: result.usage,
				output,
				instructions: INSTRUCTIONS,
				correction: CORRECTION,
				content: JSON.stringify({ tgaMd, messages: part }),
				validate: (value) => parse(value, part),
			},
			context,
		);

	for (const range of ranges) {
		if (result.stopped) {
			result.failures.push({ ...range, reason: result.stopped });
			continue;
		}
		const messages = await originals(harness, scan, range, context);
		result.messages += messages.length;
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
				else pending.push(...response.value);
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
