// 打分（阶段文档 B-5b 的 6.3）：一条笔记对一段文字（用户消息、搜索词或新记的笔记）的分数
// = 0.7 × 向量分 + 0.3 × 关键词分。自动附上、搜笔记、记一条后列出相似的，三处都用它。
// 几个数都是常量，不做成配置：都是在评测的离线题上挑的（阶段文档第 3 节），真实使用要调时再改。

/** 向量分的权重；关键词分的权重是 1 减它。 */
const VECTOR_WEIGHT = 0.7;

/** 余弦相似度换成向量分的区间：低于下限记 0，高于上限记 1，中间按比例。e5-small 的相似度挤在 0.8 到 1 之间。 */
const COSINE_FLOOR = 0.8;
const COSINE_CEILING = 0.95;

/** BM25 的分数 b 换成 b ÷ (b + BM25_HALF)：b 等于它时关键词分是 0.5，越大越接近 1。 */
const BM25_HALF = 10;

/** 关键词分只看 BM25 的前这么多条，其余的记 0。 */
export const KEYWORD_CANDIDATES = 50;

/** 自动附上：分数到这里才附（最多 ATTACH_LIMIT 条，见 recall.ts）。 */
export const ATTACH_MIN_SCORE = 0.45;

/** 记一条后列出相似的：分数到这里才列（最多 SIMILAR_LIMIT 条，见 memory.ts）。 */
export const SIMILAR_MIN_SCORE = 0.8;

/** 两个长度为 1 的向量的余弦相似度，就是点积。 */
export function cosine(a: Float32Array, b: Float32Array): number {
	let sum = 0;
	for (let i = 0; i < a.length; i++) sum += (a[i] ?? 0) * (b[i] ?? 0);
	return sum;
}

/** 向量分：余弦相似度从 COSINE_FLOOR–COSINE_CEILING 线性换到 0–1，区间外的记 0 或 1。 */
export function vectorScore(similarity: number): number {
	return Math.min(1, Math.max(0, (similarity - COSINE_FLOOR) / (COSINE_CEILING - COSINE_FLOOR)));
}

/** 关键词分：BM25 的分数 b 换成 b ÷ (b + BM25_HALF)；没对上（0 或更小）记 0。 */
export function keywordScore(bm25: number): number {
	return bm25 > 0 ? bm25 / (bm25 + BM25_HALF) : 0;
}

/** 一条候选：笔记的编号和它的向量（还没算出时为 undefined，向量分记 0）。 */
export type Candidate = { readonly id: string; readonly vector: Float32Array | undefined };

/** 一条的分数。 */
export type Scored = { readonly id: string; readonly score: number };

/**
 * 给候选打分，只要分数大于 0 的，从高到低排；分数一样的保持候选原来的先后。query 是这段文字的向量；
 * bm25 是 BM25 前 KEYWORD_CANDIDATES 条的分数（按编号），不在里面的关键词分记 0。
 */
export function rank(
	query: Float32Array,
	candidates: readonly Candidate[],
	bm25: ReadonlyMap<string, number>,
): Scored[] {
	const scored: Scored[] = [];
	for (const { id, vector } of candidates) {
		const fromVector = vector === undefined ? 0 : vectorScore(cosine(query, vector));
		const score = VECTOR_WEIGHT * fromVector + (1 - VECTOR_WEIGHT) * keywordScore(bm25.get(id) ?? 0);
		if (score > 0) scored.push({ id, score });
	}
	return scored.sort((a, b) => b.score - a.score);
}
