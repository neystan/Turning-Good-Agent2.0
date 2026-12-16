// 第一阶段只读原话。交给下一阶段的是候选、处理范围和用量，不往任何对话里追加消息。
import type { Context } from "@earendil-works/chord";
import type { Models, Usage } from "@earendil-works/pi-ai";
import type { ConversationId, Harness, ModelRef } from "@earendil-works/pi-durable";
import { arr, compile, int, obj, type Static, str } from "@earendil-works/pi-schema";
import type { ScanSubmissions } from "../storage.ts";
import { readTgaMd } from "../tga-md.ts";
import { budget, CORRECTION, chunks, INSTRUCTIONS, split } from "./input.ts";
import { requestJson } from "./request.ts";
import { type Original, originals, type Range } from "./source.ts";

const Proposal = obj({
	content: str({ minLength: 1 }),
	entryIds: arr(int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }), { minItems: 1 }),
});
type Proposal = Static<typeof Proposal>;
const validator = compile(obj({ candidates: arr(Proposal) }));

/**
 * 只有程序能补上来源对话和临时编号。origins 是它引用的条目里，Router 派来的消息各自来自 Router 的哪一句（Router 里的
 * 条目编号，去重、从小到大；一句都没有时不写，阶段文档 C-2 的 6.3）：分批时同一句来的放进同一批。随待办存进
 * tga.dreaming，下一轮重做时还在；不发给模型。
 */
export type Candidate = Proposal & {
	id: string;
	conversationId: ConversationId;
	origins?: number[];
	attempts?: number;
};

/** 候选引用的条目里，Router 派来的消息各自来自 Router 的哪一句：去重、从小到大。 */
function originsOf(entryIds: readonly number[], origins: ReadonlyMap<number, number>): number[] {
	const found = new Set(entryIds.flatMap((id) => origins.get(id) ?? []));
	return [...found].sort((a, b) => a - b);
}

export type Extraction = {
	candidates: Candidate[];
	completed: Range[];
	failures: (Range & { reason: string })[];
	usage: (Usage | undefined)[];
	messages: number;
	stopped?: string;
};

type Inputs = {
	enabled?: () => Promise<boolean>;
	harness: Harness;
	scan: ScanSubmissions;
	models: Models;
	dataDir: string;
	now: () => number;
};

/** 整段校验。只接受本次真正发给模型的编号，不能引用同对话其他段落。 */
function parse(value: unknown, messages: Original[]): Proposal[] | undefined {
	if (!validator.check(value)) return;
	const sent = new Set(messages.map((message) => message.entryId));
	for (const proposal of value.candidates) {
		if (!proposal.content.trim() || !proposal.entryIds.every((id) => sent.has(id))) return;
	}
	return value.candidates;
}

/** 按本轮固定的范围提取。返回的进度只供调用方使用，未完成的范围始终能重读。 */
export async function extractCandidates(
	{ harness, scan, models, dataDir, now, enabled }: Inputs,
	context: Context,
	{ model: ref, ranges }: { model: ModelRef; ranges: Range[] },
): Promise<Extraction> {
	const result: Extraction = { candidates: [], completed: [], failures: [], usage: [], messages: 0 };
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
				enabled,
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
		const { messages, origins } = await originals(harness, scan, range, context);
		result.messages += messages.length;
		if (!messages.length) {
			result.completed.push(range);
			continue;
		}
		// 模型或档案整体不可用时只中止本轮，分段本身处理失败才消耗次数。
		const attempts = (range.attempts ?? 0) + 1;
		const parts = chunks(messages, available);
		if (!parts.length) {
			result.failures.push({ ...range, attempts, reason: "说明、TGA.md 和最短原文也超出窗口" });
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
			if (failure) result.failures.push({ ...segment, attempts, reason: failure });
			else {
				result.completed.push(segment);
				for (const proposal of pending) {
					const from = originsOf(proposal.entryIds, origins);
					result.candidates.push({
						...proposal,
						conversationId: range.conversationId,
						id: `c${result.candidates.length + 1}`,
						...(from.length > 0 ? { origins: from } : {}),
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
