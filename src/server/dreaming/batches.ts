// 第二阶段分批只改变顺序。临时编号、向量和关键词索引都不写入正式记忆。
import { setImmediate } from "node:timers/promises";
import type { Memory } from "../memory/memory.ts";
import type { Note } from "../memory/notes.ts";
import { KEYWORD_CANDIDATES, rank } from "../memory/scoring.ts";
import { queryTerms, SearchIndex } from "../memory/search-index.ts";
import type { Candidate } from "./extract.ts";

const BATCH_SIZE = 3;
const MIN_SCORE = 0.6;
const NOTE_LIMIT_PER_CANDIDATE = 5;

export type Prepared = { candidate: Candidate; vector: Float32Array | undefined };

/** 两条候选有没有来自 Router 同一句的（origins 有交集）。 */
function sameSentence(a: Candidate, b: Candidate): boolean {
	return a.origins?.some((origin) => b.origins?.includes(origin)) ?? false;
}

/**
 * 每条按笔记算一次向量。以第一条未分批的候选为准：和它来自 Router 同一句的排在最前（阶段文档 C-2 的 6.3），保证
 * 一句话拆给几个 worker 时，几边提取出的同一件事一起交给模型；其余按相似度排。同分和无命中时都保留原来的先后。
 */
export async function batches(
	memory: Memory,
	candidates: readonly Candidate[],
	signal?: AbortSignal,
): Promise<Prepared[][]> {
	if (!candidates.length) return [];
	const remaining = new Map<string, Prepared>();
	for (const candidate of candidates) {
		signal?.throwIfAborted();
		const vector = await memory.textVector(candidate.content, "passage");
		remaining.set(candidate.id, { candidate, vector });
		await setImmediate();
	}
	const groups: Prepared[][] = [];
	const index = SearchIndex.open(":memory:", () => {});
	try {
		index.replaceScope("candidates", candidates, undefined);
		while (remaining.size) {
			signal?.throwIfAborted();
			const [first, ...rest] = remaining.values();
			const peers = rest.map(({ candidate, vector }) => ({ id: candidate.id, vector }));
			const hits = index
				.searchNotes(queryTerms(first.candidate.content), undefined, KEYWORD_CANDIDATES + 1)
				.filter((hit) => hit.id !== first.candidate.id)
				.slice(0, KEYWORD_CANDIDATES);
			const bm25 = new Map(hits.map((hit) => [hit.id, hit.score]));
			const scores =
				first.vector === undefined
					? bm25
					: new Map(rank(first.vector, peers, bm25).map((hit) => [hit.id, hit.score]));
			const together = (item: Prepared) => Number(sameSentence(first.candidate, item.candidate));
			rest.sort(
				(a, b) =>
					together(b) - together(a) || (scores.get(b.candidate.id) ?? 0) - (scores.get(a.candidate.id) ?? 0),
			);
			const group = [first, ...rest.slice(0, BATCH_SIZE - 1)];
			groups.push(group);
			for (const { candidate } of group) {
				remaining.delete(candidate.id);
				index.deleteNote("candidates", candidate.id, "");
			}
			await setImmediate();
		}
		return groups;
	} finally {
		index.close();
	}
}

/** 每批现查。多条候选命中同一编号时只留一份正文，来源和完整旧笔记保存在程序内。 */
export async function relatedNotes(memory: Memory, group: readonly Prepared[], signal?: AbortSignal) {
	const notes = new Map<string, Note>();
	const candidates = [];
	for (const { candidate, vector } of group) {
		signal?.throwIfAborted();
		const { id, content, conversationId } = candidate;
		const hits = await memory.similarNotes(content, vector, conversationId, MIN_SCORE, NOTE_LIMIT_PER_CANDIDATE);
		for (const note of hits) notes.set(note.id, note);
		candidates.push({ id, content, conversationId, noteIds: hits.map((note) => note.id) });
	}
	return { candidates, notes: [...notes.values()] };
}
