// 只给校验器本批可见的候选和旧笔记，断言它交给写入步骤的实际范围和完整正文。
import type { ConversationId } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { validatePlan } from "../src/server/dreaming/validate.ts";
import type { Note } from "../src/server/memory/notes.ts";

const candidates = [12, 34].map((id, i) => ({
	id: `c${i + 1}`,
	content: "虚构事实",
	conversationId: id as ConversationId,
	entryIds: [i + 1],
}));
const notes: Note[] = [
	{ id: "n1", scope: "global", content: "原记录", sources: [] },
	{ id: "h2", scope: 12, content: "手写内容", sources: [{ kind: "手写" }] },
];
const original = "# 档案\n## 用户\n- 中文回答\n- 先给结论\n## TGA\n保留身份\n# 其他\n不动";
const add = { action: "add", scope: "conversation", from: ["c1"], content: "新笔记" };
const edit = { action: "edit", id: "n1", from: ["c1"] };
const remove = { action: "delete", id: "n1" };

/** 对一组档案修改计算完整的新档案。 */
function apply(tgaMd: string, ...edits: [string, string][]) {
	const tgaMdEdits = edits.map(([oldText, newText]) => ({ from: ["c1"], oldText, newText }));
	return validatePlan({ notes: [], tgaMdEdits }, tgaMd, candidates, notes).nextTgaMd;
}

describe("普通笔记整批校验", () => {
	it("先删后增可追溯原笔记、手写来源，多条新增可共享来源。合并空白，按码点计数", () => {
		const result = validatePlan(
			{
				notes: [
					remove,
					{ action: "delete", id: "h2" },
					{ ...add, from: ["n1", "h2", "c1", "c1"], content: " 新\n  事实 " },
					{ ...add, scope: "global", from: ["h2", "c1", "c2"], content: "😀".repeat(500) },
				],
				tgaMdEdits: [],
			},
			original,
			candidates,
			notes,
		);
		expect(result.notes).toEqual([
			remove,
			{ action: "delete", id: "h2" },
			{ ...add, scope: 12, from: ["n1", "h2", "c1"], content: "新 事实" },
			{ ...add, scope: "global", from: ["h2", "c1", "c2"], content: "😀".repeat(500) },
		]);
		expect(result.nextTgaMd).toBe(original);
	});
	it("只改正文保留原范围，只改范围保留原正文和编号", () => {
		const result = validatePlan(
			{
				notes: [
					{ ...edit, scope: "conversation" },
					{ ...edit, id: "h2", content: "新手写内容" },
				],
				tgaMdEdits: [],
			},
			original,
			candidates,
			notes,
		);
		expect(result.notes).toEqual([
			{ ...edit, scope: 12, content: "原记录" },
			{ ...edit, id: "h2", scope: 12, content: "新手写内容" },
		]);
	});
	it.each([
		[edit],
		[{ ...add, content: "  " }],
		[{ ...add, content: "😀".repeat(501) }],
		[{ ...add, id: "n4" }],
		[{ ...add, from: [] }],
		[{ ...add, from: ["c3"] }],
		[{ ...add, from: ["h2"] }],
		[{ ...add, from: ["c1", "c2"] }],
		[{ ...edit, scope: "conversation", from: ["n1"] }],
		[{ ...edit, scope: "conversation", from: ["c1", "c2"] }],
		[{ ...remove, id: "n9" }],
		[{ ...remove, from: ["c1"] }],
		[{ ...add, scope: 12 }],
		[{ ...add, conversationId: 12 }],
		[{ ...add, path: "elsewhere" }],
		[{ ...add, time: "明天" }],
		[{ ...edit, action: "merge" }],
	])("任一操作不合法就拒绝整批 %#", (bad) => {
		expect(() => validatePlan({ notes: [add, bad], tgaMdEdits: [] }, original, candidates, notes)).toThrow();
	});
	it("拒绝同一条改两次、删两次或又改又删", () => {
		for (const operations of [
			[remove, remove],
			[remove, { ...edit, content: "新内容" }],
			[
				{ ...edit, content: "甲" },
				{ ...edit, content: "乙" },
			],
		]) {
			expect(() => validatePlan({ notes: operations, tgaMdEdits: [] }, original, candidates, notes)).toThrow();
		}
	});
});

describe("只允许精确修改 TGA.md 的用户部分", () => {
	it("可建用户一节、插入、替换和删除，保留其他部分及换行", () => {
		expect(apply("", ["", "## 用户\n喜欢简短"])).toBe("## 用户\n喜欢简短\n");
		expect(apply("## 用户\n## TGA\n", ["## 用户", "## 用户\n偏好中文"])).toBe("## 用户\n偏好中文\n## TGA\n");
		expect(apply(original, ["中文回答", "中文回答\r\n- 解释简短"], ["- 先给结论\n", ""])).toBe(
			"# 档案\n## 用户\n- 中文回答\n- 解释简短\n## TGA\n保留身份\n# 其他\n不动",
		);
	});
	it("无操作不强求有用户一节，已有超长档案只允许缩短", () => {
		expect(apply("随手写的文字")).toBe("随手写的文字");
		const long = `## 用户\n原文${"文".repeat(10001)}`;
		expect(apply(long, ["原文", "新"])).toHaveLength(long.length - 1);
		expect(() => apply(long, ["原文", "替换"])).toThrow();
		expect(() => apply(original, ["中文回答", "长".repeat(10000)])).toThrow();
	});
	it("不接受不唯一、重叠、越界、插入标题或引用未提供的来源", () => {
		for (const [text, oldText, newText] of [
			["", "", "## TGA\n规则"],
			["", "", "前言\n## 用户\n偏好"],
			["", "", "## 用户\n偏好\n# 规则"],
			["只有正文", "只有正文", "## 用户"],
			[`${original}\n## 用户`, "中文回答", "替换"],
			["## 用户\n重复\n重复", "重复", "改"],
			[original, "保留身份", "改"],
			[original, "# 档案", "改"],
			[original, "## 用户", "## 做事规范"],
			[original, "先给结论\n## TGA", "隐藏边界"],
			[original, "先给结论", "结论\n  ## 规则"],
			[original, "先给结论", "结论\n### 新节"],
			[original, "先给结论", "结论\r# 规则"],
			["## 用户\n说明\n# 外部\n内容", "内容", "改"],
			["## 用户\n说明\n  ## 外部\n内容", "内容", "改"],
			["## 用户\n说明\n外部\n===\n内容", "内容", "改"],
			[original, "先给结论", "结论\n外部\n---"],
			["## TGA\n```\n## 用户\n示例\n```", "示例", "改"],
			[original, "先给结论", "结论\n~~~"],
		])
			expect(() => apply(text, [oldText, newText])).toThrow();
		expect(() => apply(original, ["中文回答", "甲"], ["回答", "乙"])).toThrow();
		expect(() =>
			validatePlan(
				{ notes: [], tgaMdEdits: [{ oldText: "中文回答", newText: "甲", from: ["n9"] }] },
				original,
				candidates,
				notes,
			),
		).toThrow();
	});
});
