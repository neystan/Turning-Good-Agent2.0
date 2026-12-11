import { describe, expect, it } from "vitest";
import {
	ATTACH_MIN_SCORE,
	cosine,
	KEYWORD_CANDIDATES,
	keywordScore,
	rank,
	SIMILAR_MIN_SCORE,
	vectorScore,
} from "../src/server/memory/scoring.ts";
import { unit } from "./fixtures/fake-vectorizer.ts";

describe("打分", () => {
	it("几个常量和阶段文档一致", () => {
		expect([ATTACH_MIN_SCORE, SIMILAR_MIN_SCORE, KEYWORD_CANDIDATES]).toEqual([0.45, 0.8, 50]);
	});

	it("向量分：相似度 0.80–0.95 线性换到 0–1，区间外记 0 或 1", () => {
		expect(vectorScore(0.5)).toBe(0);
		expect(vectorScore(0.8)).toBe(0);
		expect(vectorScore(0.875)).toBeCloseTo(0.5, 10);
		expect(vectorScore(0.95)).toBeCloseTo(1, 10);
		expect(vectorScore(0.99)).toBe(1);
	});

	it("关键词分：BM25 的分数 b 换成 b ÷ (b + 10)，没对上的记 0", () => {
		expect(keywordScore(0)).toBe(0);
		expect(keywordScore(-3)).toBe(0);
		expect(keywordScore(10)).toBe(0.5);
		expect(keywordScore(30)).toBe(0.75);
	});

	it("余弦相似度是长度为 1 的向量的点积", () => {
		expect(cosine(unit(1, 0), unit(1, 0))).toBeCloseTo(1, 6);
		expect(cosine(unit(1, 0), unit(0, 1))).toBe(0);
		expect(cosine(unit(1, 0), unit(0.9, Math.sqrt(1 - 0.81)))).toBeCloseTo(0.9, 6);
	});

	it("0.7 × 向量分 + 0.3 × 关键词分，从高到低；还没有向量的只靠关键词分；分数为 0 的不要；一样的保持原来的先后", () => {
		const query = unit(1, 0);
		const scored = rank(
			query,
			[
				{ id: "只有关键词", vector: undefined },
				{ id: "向量一样", vector: unit(1, 0) },
				{ id: "都不像", vector: unit(0, 1) },
				{ id: "向量 0.9、关键词 10", vector: unit(0.9, Math.sqrt(1 - 0.81)) },
				{ id: "和上一条一样", vector: unit(0.9, Math.sqrt(1 - 0.81)) },
			],
			new Map([
				["只有关键词", 30],
				["向量 0.9、关键词 10", 10],
				["和上一条一样", 10],
			]),
		);
		expect(scored.map((item) => item.id)).toEqual(["向量一样", "向量 0.9、关键词 10", "和上一条一样", "只有关键词"]);
		expect(scored[0]?.score).toBeCloseTo(0.7, 6);
		expect(scored[1]?.score).toBeCloseTo(0.7 * (2 / 3) + 0.3 * 0.5, 6);
		expect(scored[3]?.score).toBeCloseTo(0.3 * 0.75, 6);
	});
});
