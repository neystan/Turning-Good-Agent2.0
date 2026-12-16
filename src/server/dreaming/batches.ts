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

/**
 * 来自 Router 同一句的候选连成一组（origins 有交集的连在一起；一条候选引用了几句时，这几句来的也连成一组），没有
 * origins 的自成一组。返回每条候选所在那一组的全部编号。
 */
function families(candidates: readonly Candidate[]): Map<string, readonly string[]> {
	const parent = new Map(candidates.map(({ id }) => [id, id]));
	/** 一条候选所在组的代表。 */
	const find = (id: string): string => {
		let at = id;
		for (let up = parent.get(at); up !== undefined && up !== at; up = parent.get(at)) at = up;
		return at;
	};
	const seen = new Map<number, string>();
	for (const { id, origins } of candidates) {
		for (const origin of origins ?? []) {
			const other = seen.get(origin);
			if (other === undefined) seen.set(origin, id);
			else parent.set(find(id), find(other));
		}
	}
	const members = new Map<string, string[]>();
	for (const { id } of candidates) members.set(find(id), [...(members.get(find(id)) ?? []), id]);
	return new Map(candidates.map(({ id }) => [id, members.get(find(id)) ?? [id]]));
}

/**
 * 每条按笔记算一次向量。以第一条未分批的候选为准：和它同一组（来自 Router 同一句，阶段文档 C-2 的 6.3）的排在最前，
 * 其余按相似度排，同分和无命中时都保留原来的先后。补空位时整组一起放：选中一条，同组还没分批的也一起放进这一批，
 * 放不下就整组留到以后的批次（C-2 整体审查第 1 条）。所以一句话拆给几个 worker 时，一组不超过 3 条就一定一起交给模型；
 * 多于 3 条时，第一条和同组里打分高的两条一批，剩下的进后面的批次。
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
	const family = families(candidates);
	/** 两条候选在不在同一组。 */
	const kin = (a: Prepared, b: Prepared) => family.get(a.candidate.id)?.includes(b.candidate.id) ?? false;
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
			const together = (item: Prepared) => Number(kin(first, item));
			rest.sort(
				(a, b) =>
					together(b) - together(a) || (scores.get(b.candidate.id) ?? 0) - (scores.get(a.candidate.id) ?? 0),
			);
			const group = [first];
			for (const item of rest) {
				if (group.length === BATCH_SIZE) break;
				if (group.includes(item)) continue;
				if (together(item)) {
					group.push(item);
					continue;
				}
				// 同组还没分批的整组一起放（按上面排好的先后）；放不下就都留到以后的批次。
				const whole = rest.filter((other) => !group.includes(other) && kin(item, other));
				if (group.length + whole.length <= BATCH_SIZE) group.push(...whole);
			}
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
