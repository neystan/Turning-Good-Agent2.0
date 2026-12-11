// 测试用：假的向量器（B-5b），不下载、不加载真实的模型。文字对应的向量由测试给出，余弦相似度可以算得准；
// 没给的文字各占一个专属的维度，和别的都不像。
import { DIMENSIONS, type EmbedKind, type Vectorizer } from "../../src/server/memory/embedder.ts";

/** 没给的文字从这一维起，一句占一维。测试给的向量只用前面几维。 */
const FIRST_SPARE = 100;

/** 把几个分量补零到 DIMENSIONS 维，再归一化成长度 1。 */
export function unit(...parts: number[]): Float32Array {
	const vector = new Float32Array(DIMENSIONS);
	vector.set(parts);
	const norm = Math.hypot(...parts);
	return vector.map((value) => value / norm);
}

export type FakeVectorizer = Vectorizer & {
	/** 算过的文字，按先后，写成"种类: 文字"。 */
	readonly calls: string[];
	/** 关过没有。 */
	readonly closed: boolean;
	/** 文字里含有它时出错（测试"算向量出错"）。 */
	failOn: string | undefined;
};

/**
 * 假的向量器。table 的键是"query: 文字"或"passage: 文字"（和真实模型的前缀一样），值是几个分量，补零、归一化。
 * 没给的文字按第一次见到的先后，各占从第 FIRST_SPARE 维起的一维，和表里的、和别的没给的余弦都是 0。
 * model 是模型的名字，换一个就表示换了模型。
 */
export function fakeVectorizer(table: Record<string, readonly number[]>, model = "fake-1"): FakeVectorizer {
	const spare = new Map<string, number>();
	const calls: string[] = [];
	let closed = false;
	const fake: FakeVectorizer = {
		model,
		calls,
		get closed() {
			return closed;
		},
		failOn: undefined,
		async embed(text: string, kind: EmbedKind): Promise<Float32Array> {
			const key = `${kind}: ${text}`;
			if (closed) throw new Error("向量模型已经关了");
			if (fake.failOn !== undefined && text.includes(fake.failOn)) throw new Error("假的向量器出错");
			calls.push(key);
			const parts = table[key];
			if (parts !== undefined) return unit(...parts);
			let dim = spare.get(key);
			if (dim === undefined) {
				dim = FIRST_SPARE + spare.size;
				spare.set(key, dim);
			}
			const vector = new Float32Array(DIMENSIONS);
			vector[dim] = 1;
			return vector;
		},
		async close(): Promise<void> {
			closed = true;
		},
	};
	return fake;
}
