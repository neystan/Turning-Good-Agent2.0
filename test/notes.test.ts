import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	charCount,
	formatNoteFile,
	minuteText,
	type Note,
	normalizeContent,
	noteLine,
	noteMeta,
	notesOf,
	parseNoteFile,
	replacingNote,
	scopeLabel,
	withNote,
	withoutNote,
} from "../src/server/memory/notes.ts";

/** 手写的笔记的编号：h 加上内容的 SHA-256 的前 8 位。 */
function hashId(content: string): string {
	return `h${createHash("sha256").update(content).digest("hex").slice(0, 8)}`;
}

/** 一个全局笔记文件：标题、空行、一条记的、一条改过的、开发者加的说明、一条手写的。 */
const GLOBAL = [
	"# 全局笔记",
	"",
	"- 用户的车险 2027-03-15 到期，打算换一家保险公司。",
	"  〔n5130｜记：对话 12 · 条目 5123 · 2026-12-10 20:15〕",
	"- 车险报价：A 公司 4200 元，B 公司 3900 元。",
	"  〔n5131｜记：对话 12 · 2026-12-10 20:16｜改：对话 60 · 条目 9010 · 2027-03-01 09:41〕",
	"这一行是开发者写的说明",
	"-  老婆对花生过敏。  ",
	"",
].join("\n");

describe("笔记文件的解析和写回", () => {
	it("认出笔记和来源行；认不出的行原样保留；写回和原文一模一样", () => {
		const file = parseNoteFile(GLOBAL, "global", new Set());
		expect(notesOf(file)).toEqual([
			{
				id: "n5130",
				scope: "global",
				content: "用户的车险 2027-03-15 到期，打算换一家保险公司。",
				sources: [{ kind: "记", conversationId: 12, entryId: 5123, time: "2026-12-10 20:15" }],
			},
			{
				id: "n5131",
				scope: "global",
				content: "车险报价：A 公司 4200 元，B 公司 3900 元。",
				sources: [
					{ kind: "记", conversationId: 12, time: "2026-12-10 20:16" },
					{ kind: "改", conversationId: 60, entryId: 9010, time: "2027-03-01 09:41" },
				],
			},
			// 手写的：没有来源行，编号按去掉首尾空白的内容算。
			{ id: hashId("老婆对花生过敏。"), scope: "global", content: "老婆对花生过敏。", sources: [{ kind: "手写" }] },
		]);
		expect(formatNoteFile(file)).toBe(GLOBAL);
	});

	it("来源行改坏了、编号的格式不对、编号被占了：那条当作手写的，来源行当作认不出的行原样保留", () => {
		const text = [
			"- 坏了的来源行",
			"  〔n5130｜记：对话 12 · 条目 · 2026-12-10 20:15〕",
			"- 编号的格式不对",
			"  〔n51ab｜记：对话 12 · 条目 5123 · 2026-12-10 20:15〕",
			"- 编号重了",
			"  〔n7｜记：对话 3 · 2026-12-10 20:15〕",
			"- 第一项是改",
			"  〔n8｜改：对话 3 · 2026-12-10 20:15〕",
			"- n 开头的写了手写",
			"  〔n9｜手写〕",
			"-",
			"- ",
			"",
		].join("\n");
		const file = parseNoteFile(text, 3, new Set(["n7"]));
		expect(notesOf(file).map((note) => [note.id, note.content, note.sources])).toEqual([
			[hashId("坏了的来源行"), "坏了的来源行", [{ kind: "手写" }]],
			[hashId("编号的格式不对"), "编号的格式不对", [{ kind: "手写" }]],
			[hashId("编号重了"), "编号重了", [{ kind: "手写" }]],
			[hashId("第一项是改"), "第一项是改", [{ kind: "手写" }]],
			[hashId("n 开头的写了手写"), "n 开头的写了手写", [{ kind: "手写" }]],
		]);
		// 内容是空的"- "不算笔记。
		expect(formatNoteFile(file)).toBe(text);
	});

	it("手写的笔记内容相同：编号不重，后一条加上序号再算", () => {
		const taken = new Set<string>([hashId("同一句")]);
		const file = parseNoteFile("- 同一句\n- 同一句\n", "global", taken);
		const ids = notesOf(file).map((note) => note.id);
		expect(ids[0]).not.toBe(hashId("同一句"));
		expect(ids[1]).not.toBe(ids[0]);
		expect(ids.every((id) => /^h[0-9a-f]{8}$/.test(id))).toBe(true);
		expect(taken.size).toBe(3);
	});

	it("加一条：新文件先写标题和空行；加在末尾；改一条原地改写，来源行重写；删一条去掉它的行", () => {
		const note: Note = {
			id: "n5131",
			scope: 12,
			content: "车险报价：A 公司 4200 元，B 公司 3900 元（2026-12-10）。",
			sources: [{ kind: "记", conversationId: 12, entryId: 5123, time: "2026-12-10 20:16" }],
		};
		const created = withNote(undefined, note);
		expect(formatNoteFile(created)).toBe(
			"# 对话 12 的笔记\n\n- 车险报价：A 公司 4200 元，B 公司 3900 元（2026-12-10）。\n  〔n5131｜记：对话 12 · 条目 5123 · 2026-12-10 20:16〕\n",
		);
		expect(formatNoteFile(withNote(undefined, { ...note, scope: "global" }))).toMatch(/^# 全局笔记\n\n- /);

		const file = parseNoteFile(GLOBAL, "global", new Set());
		const added = withNote(file, { ...note, id: "n6000", scope: "global" });
		expect(formatNoteFile(added)).toBe(
			`${GLOBAL}- 车险报价：A 公司 4200 元，B 公司 3900 元（2026-12-10）。\n  〔n6000｜记：对话 12 · 条目 5123 · 2026-12-10 20:16〕\n`,
		);

		// 手写的改过以后补上来源行，编号不变。
		const handwritten = notesOf(file)[2]!;
		const edited = replacingNote(file, {
			...handwritten,
			content: "老婆对花生和芒果过敏。",
			sources: [...handwritten.sources, { kind: "改", conversationId: 60, entryId: 9010, time: "2027-03-01 09:41" }],
		});
		expect(formatNoteFile(edited)).toBe(
			GLOBAL.replace(
				"-  老婆对花生过敏。  \n",
				`- 老婆对花生和芒果过敏。\n  〔${handwritten.id}｜手写｜改：对话 60 · 条目 9010 · 2027-03-01 09:41〕\n`,
			),
		);
		// 写回再读，编号和来源都对。
		const reread = notesOf(parseNoteFile(formatNoteFile(edited), "global", new Set()))[2]!;
		expect(reread.id).toBe(handwritten.id);
		expect(reread.sources).toEqual([
			{ kind: "手写" },
			{ kind: "改", conversationId: 60, entryId: 9010, time: "2027-03-01 09:41" },
		]);

		expect(formatNoteFile(withoutNote(file, "n5130"))).toBe(
			GLOBAL.replace(
				"- 用户的车险 2027-03-15 到期，打算换一家保险公司。\n  〔n5130｜记：对话 12 · 条目 5123 · 2026-12-10 20:15〕\n",
				"",
			),
		);
		expect(formatNoteFile(withoutNote(file, handwritten.id))).toBe(GLOBAL.replace("-  老婆对花生过敏。  \n", ""));
	});

	it("内容：换行和连续的空白合成一个空格，去掉首尾空白；字数按码点数", () => {
		expect(normalizeContent("  第一行\n第二行\t\t第三行　 ")).toBe("第一行 第二行 第三行");
		expect(charCount("😀车险 a")).toBe(5);
	});
});

describe("括号里的说明", () => {
	const recorded: Note = {
		id: "n5130",
		scope: "global",
		content: "用户的车险 2027-03-15 到期。",
		sources: [{ kind: "记", conversationId: 12, entryId: 5123, time: "2026-12-10 20:15" }],
	};

	it("没改过、改过（同一个对话只列一次）、手写、手写改过；找不到用户消息时没有条目", () => {
		expect(noteMeta(recorded)).toBe("（n5130，全局，记于 2026-12-10，对话 12 条目 5123）");
		const edited: Note = {
			...recorded,
			sources: [
				...recorded.sources,
				{ kind: "改", conversationId: 60, entryId: 9010, time: "2027-03-01 09:41" },
				{ kind: "改", conversationId: 61, time: "2027-03-02 10:00" },
				{ kind: "改", conversationId: 60, entryId: 9100, time: "2027-03-05 08:00" },
			],
		};
		expect(noteMeta(edited)).toBe("（n5130，全局，最后改于 2027-03-05；记于对话 12 条目 5123，在对话 60、61 改过）");
		const handwritten: Note = { id: "h1a2b3c4d", scope: "global", content: "手写的", sources: [{ kind: "手写" }] };
		expect(noteMeta(handwritten)).toBe("（h1a2b3c4d，全局，手写）");
		expect(
			noteMeta({
				...handwritten,
				sources: [{ kind: "手写" }, { kind: "改", conversationId: 60, entryId: 9010, time: "2027-03-01 09:41" }],
			}),
		).toBe("（h1a2b3c4d，全局，最后改于 2027-03-01；手写，在对话 60 改过）");
		expect(noteMeta({ ...recorded, sources: [{ kind: "记", conversationId: 12, time: "2026-12-10 20:15" }] })).toBe(
			"（n5130，全局，记于 2026-12-10，对话 12）",
		);
	});

	it("范围：全局；当前对话的写本对话，别的对话写对话编号；一行是内容加说明", () => {
		expect(scopeLabel("global", 12)).toBe("全局");
		expect(scopeLabel(12, 12)).toBe("本对话");
		expect(scopeLabel(12, 60)).toBe("对话 12");
		expect(scopeLabel(12)).toBe("对话 12");
		expect(noteLine({ ...recorded, scope: 12 }, 12)).toBe(
			"- 用户的车险 2027-03-15 到期。（n5130，本对话，记于 2026-12-10，对话 12 条目 5123）",
		);
	});

	it("来源里的时间按给定的时区写到分钟，不带时差", () => {
		const time = Date.UTC(2026, 11, 10, 12, 15, 59);
		expect(minuteText(time, "Asia/Shanghai")).toBe("2026-12-10 20:15");
		expect(minuteText(time, "UTC")).toBe("2026-12-10 12:15");
		expect(minuteText(Date.UTC(2026, 11, 31, 16, 0), "Asia/Shanghai")).toBe("2027-01-01 00:00");
	});
});
