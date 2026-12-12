import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { usageLines } from "../src/cli/ui/usage-panel.ts";
import { usage } from "./fixtures/usage.ts";

/** 一行里 word 前面的文字在终端里占几列：用来检查各列对齐。 */
function columnOf(line: string, word: string): number {
	const at = line.indexOf(word);
	expect(at, `${line} 里没有 ${word}`).toBeGreaterThanOrEqual(0);
	return visibleWidth(line.slice(0, at));
}

describe("/usage 的面板（阶段文档 B-8 的 6.2）", () => {
	it("本对话和所有对话的合计各一块，每个模型一行：输入（缓存命中率）、输出、估算的费用；没价格的写价格未知；各列对齐", () => {
		const current = { models: { "deepseek/deepseek-flash": usage(300_000, 35_000, 900_000, 0, 0.137) }, tools: {} };
		const total = {
			models: {
				"my-proxy/model-a": usage(300_000, 12_000, 0, 0, 0),
				"deepseek/deepseek-flash": usage(2_380_000, 210_000, 6_120_000, 0, 1.003),
			},
			tools: {},
		};
		const lines = usageLines(41, current, total);
		expect(lines).toHaveLength(5);
		expect(lines[0]).toBe("本对话 #41");
		expect(lines[1]).toMatch(
			/^ {2}deepseek\/deepseek-flash {3}输入 1\.2M（缓存命中 75%） {3}输出 35k {4}约 \$0\.137$/,
		);
		expect(lines[2]).toBe("所有对话合计");
		// 按费用从高到低：有价格的在前。
		expect(lines[3]).toMatch(
			/^ {2}deepseek\/deepseek-flash {3}输入 8\.5M（缓存命中 72%） {3}输出 210k {3}约 \$1\.003$/,
		);
		expect(lines[4]).toMatch(/^ {2}my-proxy\/model-a +输入 300k +输出 12k +价格未知$/);
		const rows = [lines[1], lines[3], lines[4]] as string[];
		for (const word of ["输入", "输出"]) expect(new Set(rows.map((row) => columnOf(row, word))).size).toBe(1);
		expect(columnOf(rows[0] as string, "约")).toBe(columnOf(rows[2] as string, "价格未知"));
	});

	it("没有用量的一块写还没有用量；token 和费用都是 0 的不列；工具写工具 名字；只有缓存写也算出命中率", () => {
		const total = {
			models: { "faux/faux-1": usage(0, 0, 0, 0, 0), "anthropic/claude-x": usage(100, 10, 0, 900, 0.01) },
			tools: { web_fetch: usage(500, 20, 0, 0, 0.001) },
		};
		const lines = usageLines(7, undefined, total);
		expect(lines).toHaveLength(5);
		expect(lines.slice(0, 3)).toEqual(["本对话 #7", "  还没有用量", "所有对话合计"]);
		expect(lines[3]).toMatch(/^ {2}anthropic\/claude-x +输入 1\.0k（缓存命中 0%） +输出 10 +约 \$0\.010$/);
		expect(lines[4]).toMatch(/^ {2}工具 web_fetch +输入 500 +输出 20 +约 \$0\.001$/);
		expect(usageLines(7, { models: {}, tools: {} }, { models: {}, tools: {} })).toEqual([
			"本对话 #7",
			"  还没有用量",
			"所有对话合计",
			"  还没有用量",
		]);
	});

	it("缓存命中率是缓存读占输入（输入、缓存读、缓存写之和）的百分比，四舍五入取整", () => {
		const total = {
			models: {
				// 200 ÷ 300 = 66.7%，写 67%。
				"a/round": usage(100, 10, 200, 0, 0.002),
				// 600 ÷ 1000 = 60%：分母算上缓存写。
				"b/write": usage(100, 10, 600, 300, 0.001),
			},
			tools: {},
		};
		const lines = usageLines(1, undefined, total);
		expect(lines[3]).toMatch(/^ {2}a\/round +输入 300（缓存命中 67%） +输出 10 +约 \$0\.002$/u);
		expect(lines[4]).toMatch(/^ {2}b\/write +输入 1\.0k（缓存命中 60%） +输出 10 +约 \$0\.001$/u);
	});

	it("费用一样时按 token 数排，再一样按名字；名字来自后端，去掉控制序列", () => {
		const total = {
			models: {
				"b/small": usage(10, 0, 0, 0, 0),
				"a/small": usage(10, 0, 0, 0, 0),
				"c/large": usage(5000, 0, 0, 0, 0),
				"evil\x1b[2J/model": usage(1, 0, 0, 0, 0.5),
			},
			tools: {},
		};
		const names = usageLines(1, undefined, total)
			.slice(3)
			.map((line) => line.trim().split(/\s{3,}/u)[0]);
		expect(names).toEqual(["evil/model", "c/large", "a/small", "b/small"]);
	});
});
