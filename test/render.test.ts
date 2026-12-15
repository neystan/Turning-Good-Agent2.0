import type { ConversationRecord, EntryRecord, TranscriptView } from "@earendil-works/pi-durable";
import { type Component, stripTerminalSequences, Text, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import type { ConnectionState, PendingMessage } from "../src/cli/connection.ts";
import {
	AnswerView,
	ago,
	attachedNotesView,
	type CallArgs,
	conversationItem,
	costText,
	currentModel,
	entryView,
	LiveToolsView,
	liveAnswer,
	modelItem,
	problemsText,
	QueueView,
	statusText,
	tokenText,
} from "../src/cli/ui/render.ts";
import { timeParts } from "../src/shared/time-parts.ts";
import { usage } from "./fixtures/usage.ts";

/** 组件按 width 渲染后的文字：去掉颜色等控制序列和行尾空格。同时检查每行都不超过宽度。 */
function textOf(component: Component, width = 40): string[] {
	const lines = component.render(width);
	for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
	return lines.map((line) => stripTerminalSequences(line).trimEnd());
}

/** 一段多行文字去掉控制序列后的各行。 */
function plain(text: string): string[] {
	return text === "" ? [] : text.split("\n").map((line) => stripTerminalSequences(line));
}

let nextId = 1;

/** 测试用的条目。 */
function entry(kind: string, model?: unknown): EntryRecord {
	return { id: nextId++, conversationId: 1, kind, model: model === undefined ? undefined : [model] } as EntryRecord;
}

/** 测试用的用户消息条目。 */
function userEntry(content: unknown): EntryRecord {
	return entry("pi.user", { role: "user", content, timestamp: 0 });
}

/** 测试用的回答条目。 */
function answerEntry(content: unknown[], stopReason = "stop", errorMessage?: string): EntryRecord {
	return entry("pi.assistant", { role: "assistant", content, stopReason, errorMessage });
}

/** 测试用的连接状态：docs 是视图里的内置文档；不给 docs 时还没有视图。 */
function stateWith(options: {
	status?: ConnectionState["status"];
	conversationId?: number;
	docs?: Record<string, unknown>;
	pending?: PendingMessage[];
	error?: string;
	connectFailure?: string;
}): ConnectionState {
	const view =
		options.docs === undefined
			? undefined
			: ({ conversation: {} as ConversationRecord, docs: options.docs, items: [] } as unknown as TranscriptView);
	return {
		status: options.status ?? "connected",
		conversationId: options.conversationId ?? 1,
		view,
		pending: options.pending ?? [],
		error: options.error,
		connectFailure: options.connectFailure,
		attachedNotes: new Map(),
	};
}

describe("条目的显示", () => {
	it("用户消息：第一行前面是 ›，换行和折行后对齐缩进，原样显示不按 Markdown 渲染", () => {
		expect(textOf(entryView(userEntry("你好\n**不加粗**")))).toEqual(["› 你好", "  **不加粗**"]);
		// 宽度 12：每行除去前缀最多 10 列，也就是 5 个汉字。
		expect(textOf(entryView(userEntry("一二三四五六七八九十")), 12)).toEqual(["› 一二三四五", "  六七八九十"]);
		expect(textOf(entryView(userEntry([{ type: "text", text: "看图：" }, { type: "image" }])))).toEqual([
			"› 看图：[图片]",
		]);
	});

	it("回答：思考内容灰色斜体在上，空一行后是按 Markdown 渲染的正文", () => {
		const view = entryView(
			answerEntry([
				{ type: "thinking", thinking: "先想一想" },
				{ type: "text", text: "**答案**是 42" },
			]),
		);
		expect(textOf(view)).toEqual(["先想一想", "", "答案是 42"]);
		const [thinking] = view.render(40);
		expect(thinking).toContain("\x1b[3m");
		expect(thinking).toContain("\x1b[38;5;8m");
	});

	it("回答没有正常结束：末尾加一句说明", () => {
		const text = [{ type: "text", text: "说到一半" }];
		expect(textOf(entryView(answerEntry(text, "aborted")))).toEqual(["说到一半", "（已中断）"]);
		expect(textOf(entryView(answerEntry(text, "error", "额度不足")))).toEqual(["说到一半", "出错：额度不足"]);
		expect(textOf(entryView(answerEntry([], "error")))).toEqual(["出错：原因不明"]);
		expect(textOf(entryView(answerEntry(text, "length")))).toEqual(["说到一半", "（回答达到长度上限，被截断了）"]);
	});

	it("压缩、系统提示、重置和其他种类各显示一行提示", () => {
		expect(textOf(entryView(entry("pi.compaction")))).toEqual(["已压缩较早的内容"]);
		expect(textOf(entryView(entry("pi.system")))).toEqual(["系统提示已更新"]);
		expect(textOf(entryView(entry("pi.reset")))).toEqual(["开始了新的上下文"]);
		expect(textOf(entryView(entry("test.note")))).toEqual(["test.note"]);
	});

	it("回报（C-1 的 6.8）：直接说的照用户消息显示，下面一行发给谁；回答是带颜色的一行，下面缩进两格按 Markdown 渲染；没答成一行红字", () => {
		const at = Date.UTC(2026, 11, 15, 1, 52);
		const time = timeParts(at, Intl.DateTimeFormat().resolvedOptions().timeZone).time;
		expect(
			textOf(
				entryView(
					reportEntry("tga.worker-input", { worker: 12, title: "车险", entry: 30, text: "续保\n**原样**" }, at),
				),
			),
		).toEqual(["› 续保", "  **原样**", "▸ worker  发给 #12《车险》"]);
		// 还没有标题的 worker（/new 建的，还没有消息）只写编号。
		expect(
			textOf(entryView(reportEntry("tga.worker-input", { worker: 15, title: "", entry: 31, text: "你好" }, at))),
		).toEqual(["› 你好", "▸ worker  发给 #15"]);

		const answer = entryView(
			reportEntry(
				"tga.worker-answer",
				{ worker: 12, title: "车险", answer: 40, cause: "router", text: "**三家**都问过了\n\n- 甲\n- 乙" },
				at,
			),
		);
		expect(textOf(answer)).toEqual([`#12 车险 · ${time}`, "  三家都问过了", "", "  - 甲", "  - 乙"]);
		expect(answer.render(40)[0]).toContain("\x1b[38;5;6m");
		// 起因：定时任务、后台命令、子 agent 写明编号，没有编号时不写；Router 派的、直接说的不写。
		const head = (cause: string, causeId?: string) =>
			textOf(
				entryView(
					reportEntry(
						"tga.worker-answer",
						{
							worker: 2,
							title: "日常",
							answer: 41,
							cause,
							...(causeId === undefined ? {} : { causeId }),
							text: "好",
						},
						at,
					),
				),
				60,
			)[0];
		expect(head("schedule", "s5200")).toBe(`#2 日常 · ${time} · 定时任务 s5200`);
		expect(head("background", "b5300")).toBe(`#2 日常 · ${time} · 后台命令 b5300 跑完`);
		expect(head("subagent", "a5400")).toBe(`#2 日常 · ${time} · 子 agent a5400 回来了`);
		expect(head("subagent")).toBe(`#2 日常 · ${time} · 子 agent 回来了`);
		expect(head("direct")).toBe(`#2 日常 · ${time}`);
		// 没有回答文字时只有那一行；没有标题时只写编号。
		expect(
			textOf(
				entryView(
					reportEntry("tga.worker-answer", { worker: 15, title: "", answer: 42, cause: "direct", text: "" }, at),
				),
			),
		).toEqual([`#15 · ${time}`]);

		const failed = entryView(
			reportEntry("tga.worker-failed", { worker: 13, title: "成都出差", reason: "模型请求出错" }, at),
		);
		expect(textOf(failed, 60)).toEqual([`#13 成都出差 · ${time} · 没答成：模型请求出错`]);
		expect(failed.render(60)[0]).toContain("\x1b[38;5;1m");

		// data 认不出时，和其他种类一样只显示种类名。
		expect(textOf(entryView(reportEntry("tga.worker-answer", { title: "车险" }, at)))).toEqual(["tga.worker-answer"]);
	});
});

/** 测试用的回报条目（C-1 的 6.5）：data 是后端写的，model 是给 Router 看的那一行，时间是 timestamp。 */
function reportEntry(kind: string, data: unknown, timestamp: number): EntryRecord {
	const model = [{ role: "user", content: "［给 Router 看的一行］", timestamp }];
	return { id: nextId++, conversationId: 1, kind, data, model } as unknown as EntryRecord;
}

/** 测试用的诊断。 */
type Diagnostic = { severity: "info" | "warn" | "error"; message: string };

/**
 * 测试用的工具结果条目，和 pi-durable 写的一样：内容是输出的各段文字；有诊断时内容末尾再加一段给模型看的
 * <harness> 诊断块，结构化的诊断放在 data.diagnostics。details 是工具给界面的数据。
 */
function resultEntry(options: {
	name: string;
	output?: string[];
	isError?: boolean;
	diagnostics?: Diagnostic[];
	details?: unknown;
}): EntryRecord {
	const diagnostics = options.diagnostics ?? [];
	const content = (options.output ?? []).map((text) => ({ type: "text", text }));
	if (diagnostics.length > 0) {
		const block = diagnostics.map((diagnostic) => `[${diagnostic.severity}] ${diagnostic.message}`).join("\n");
		content.push({ type: "text", text: `<harness>\n${block}\n</harness>` });
	}
	const message = {
		role: "toolResult",
		toolCallId: "c1",
		toolName: options.name,
		content,
		details: options.details,
		isError: options.isError ?? false,
		timestamp: 0,
	};
	const record = { id: nextId++, conversationId: 1, kind: "pi.tool-result", model: [message], data: { diagnostics } };
	return record as unknown as EntryRecord;
}

/** 一个总是找到 args 的参数查找函数。 */
function argsAre(args: CallArgs): () => CallArgs {
	return () => args;
}

describe("工具调用的显示", () => {
	it("MCP 只展示带服务名的调用和一行预览，过滤终端控制序列，报错用红色", () => {
		const name = "mcp__weather__forecast";
		const args = argsAre({ path: "不显示参数" });
		const output = ["[外部内容] 给模型的提示", "明天晴"];
		const view = entryView(resultEntry({ name, output, details: { mcpPreview: "\x1b[2J明天晴" } }), args);
		expect(textOf(view)).toEqual([`▸ ${name}`, "  明天晴"]);
		expect(view.render(80)[1]).not.toContain("\x1b[2J");
		const error = entryView(resultEntry({ name, isError: true, output, details: { mcpPreview: "没有资料" } }), args);
		expect(textOf(error)).toEqual([`▸ ${name}`, "  出错：没有资料"]);
		expect(error.render(80)[1]).toContain("\x1b[38;5;1m");
	});

	it("bash：调用行是命令的第一行，多行时加…；下面缩进两格是输出的最后 5 行，灰色", () => {
		const view = entryView(
			resultEntry({ name: "bash", output: ["1\n2\n3\n4\n5\n6\n7\n"] }),
			argsAre({ command: "for i in $(seq 7); do\n  echo $i\ndone" }),
		);
		expect(textOf(view)).toEqual(["▸ bash  for i in $(seq 7); do…", "  3", "  4", "  5", "  6", "  7"]);
		expect(view.render(40)[1]).toContain("\x1b[38;5;8m");
		expect(textOf(entryView(resultEntry({ name: "bash", output: [] }), argsAre({ command: "true" })))).toEqual([
			"▸ bash  true",
			"  （没有输出）",
		]);
	});

	it("读、写、编辑成功：调用行写 path，下面是灰色的完成，不显示读到的内容", () => {
		for (const name of ["read", "write", "edit"]) {
			const view = entryView(resultEntry({ name, output: ["文件内容"] }), argsAre({ path: "notes/a.txt" }));
			expect(textOf(view)).toEqual([`▸ ${name}  notes/a.txt`, "  完成"]);
		}
	});

	it("出错：最后一行是红色的原因，取第一条 error 级别的诊断，没有时取输出的最后一行；诊断块不显示", () => {
		const failed = entryView(
			resultEntry({
				name: "bash",
				output: ["出了点问题\n"],
				isError: true,
				diagnostics: [
					{ severity: "info", message: "Full output: /tmp/out.txt" },
					{ severity: "error", message: "Command exited with code 3" },
				],
			}),
			argsAre({ command: "make" }),
		);
		expect(textOf(failed)).toEqual(["▸ bash  make", "  出了点问题", "  出错：Command exited with code 3"]);
		expect(failed.render(40)[2]).toContain("\x1b[38;5;1m");

		const missing = entryView(
			resultEntry({ name: "read", output: ["第一行\nENOENT: no such file"], isError: true }),
			argsAre({ path: "a.txt" }),
		);
		expect(textOf(missing)).toEqual(["▸ read  a.txt", "  出错：ENOENT: no such file"]);
		expect(textOf(entryView(resultEntry({ name: "edit", isError: true }), argsAre({ path: "a.txt" })))).toEqual([
			"▸ edit  a.txt",
			"  出错：原因不明",
		]);
	});

	it("终端控制序列、制表符和其他控制字符不会原样显示", () => {
		const view = entryView(
			resultEntry({ name: "bash", output: ["\x1b[31m红色\x1b[0m\t对齐\r进度\x07响铃"] }),
			argsAre({ command: "printf '\\x1b]0;标题\\x07'\x1b[2J" }),
		);
		const lines = view.render(80);
		for (const line of lines) {
			expect(line).not.toMatch(/\x1b\[31m|\x1b\[2J|[\t\r\x07]/);
		}
		expect(textOf(view, 80)).toEqual(["▸ bash  printf '\\x1b]0;标题\\x07'", "  红色   对齐 进度 响铃"]);
	});

	it("每行超过宽度时截断，不折行；找不到参数时调用行只写工具名", () => {
		const long = "很长的一行输出".repeat(10);
		expect(textOf(entryView(resultEntry({ name: "bash", output: [long] }), argsAre({ command: long })), 20)).toEqual([
			"▸ bash  很长的一行…",
			"  很长的一行输出很…",
		]);
		expect(textOf(entryView(resultEntry({ name: "write", output: [] })))).toEqual(["▸ write", "  完成"]);
	});

	it("网页工具：调用行写查询和网址，只取第一行；web_search 成功写结果条数，拿不到时写完成；外部内容提示不显示；出错时和其他工具一样", () => {
		const output = ["[外部内容] 下面是网页搜索或抓取的结果……", "Title: 一篇\nURL: https://example.org/"];
		const search = (details?: unknown) =>
			textOf(
				entryView(resultEntry({ name: "web_search", output, details }), argsAre({ query: "怎么写测试\n第二行" })),
			);
		expect(search({ results: 3 })).toEqual(["▸ web_search  怎么写测试…", "  3 条结果"]);
		expect(search({ results: 0 })).toEqual(["▸ web_search  怎么写测试…", "  0 条结果"]);
		expect(search()).toEqual(["▸ web_search  怎么写测试…", "  完成"]);
		expect(search({ results: "三" })).toEqual(["▸ web_search  怎么写测试…", "  完成"]);

		const rejected = entryView(
			resultEntry({ name: "web_fetch", output: ["不允许访问本机"], isError: true }),
			argsAre({ url: "http://localhost:7420/" }),
		);
		expect(textOf(rejected)).toEqual(["▸ web_fetch  http://localhost:7420/", "  出错：不允许访问本机"]);
	});

	it("web_fetch 成功：第一行是标题，没有时写网址，经 Jina 时注明；截断时第二行写全文文件，没存成时写全文没能保存", () => {
		const url = "https://example.org/a";
		const fetched = (details: unknown) =>
			textOf(entryView(resultEntry({ name: "web_fetch", output: ["正文"], details }), argsAre({ url })));
		const call = `▸ web_fetch  ${url}`;
		expect(fetched({ url, title: "一篇文章", via: "direct", truncated: false })).toEqual([call, "  一篇文章"]);
		expect(fetched({ url, via: "jina", truncated: false })).toEqual([call, `  ${url}（经 Jina）`]);
		const file = "web/7-example.org.md";
		expect(fetched({ url, title: "长文", via: "direct", truncated: true, file })).toEqual([
			call,
			"  长文",
			`  全文在 ${file}`,
		]);
		expect(fetched({ url, title: "长文", via: "jina", truncated: true })).toEqual([
			call,
			"  长文（经 Jina）",
			"  全文没能保存",
		]);
		expect(fetched(undefined)).toEqual([call, "  完成"]);

		// 标题来自网页：去掉终端控制序列，换行换成空格，结果是灰色。
		const hostile = entryView(
			resultEntry({
				name: "web_fetch",
				details: { url, title: "标题\x1b]0;改标题\x07\x1b[31m红\r\n第二行", via: "direct", truncated: false },
			}),
			argsAre({ url }),
		);
		const lines = hostile.render(40);
		for (const line of lines) expect(line).not.toMatch(/\x1b\]0;|\x1b\[31m|[\r\x07]/);
		expect(lines[1]).toContain("\x1b[38;5;8m");
		expect(textOf(hostile)).toEqual([call, "  标题红 第二行"]);
	});

	it("edit_tga_md：调用行不写参数；成功时先列删掉的行（-），再列加上的行（+），灰色，最多 10 行，多了写总数；都没有或拿不到时写完成", () => {
		// 模型多给了 path 也不显示。
		const args = argsAre({ path: "TGA.md", edits: [{ oldText: "甲", newText: "乙" }] });
		const edited = (details?: unknown) =>
			textOf(entryView(resultEntry({ name: "edit_tga_md", output: ["TGA.md 已更新：……"], details }), args));
		expect(edited({ added: ["喜欢简短的回答"], removed: [], chars: 20 })).toEqual([
			"▸ edit_tga_md",
			"  + 喜欢简短的回答",
		]);
		expect(edited({ added: ["先说结论，再讲理由。"], removed: ["先说结论。"], chars: 40 })).toEqual([
			"▸ edit_tga_md",
			"  - 先说结论。",
			"  + 先说结论，再讲理由。",
		]);

		const numbered = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}`);
		expect(edited({ added: numbered("加", 6), removed: numbered("删", 4), chars: 100 })).toEqual([
			"▸ edit_tga_md",
			...numbered("  - 删", 4),
			...numbered("  + 加", 6),
		]);
		expect(edited({ added: numbered("加", 8), removed: numbered("删", 4), chars: 100 })).toEqual([
			"▸ edit_tga_md",
			...numbered("  - 删", 4),
			...numbered("  + 加", 6),
			"  ……共 12 行",
		]);

		// 没有变化，或者只改了空行；拿不到 details，或者格式不对。
		expect(edited({ added: [], removed: [], chars: 0 })).toEqual(["▸ edit_tga_md", "  完成"]);
		expect(edited()).toEqual(["▸ edit_tga_md", "  完成"]);
		expect(edited({ added: "一行", removed: [3] })).toEqual(["▸ edit_tga_md", "  完成"]);

		// 行的内容来自 TGA.md：去掉终端控制序列，结果是灰色。
		const hostile = entryView(
			resultEntry({
				name: "edit_tga_md",
				details: { added: ["\x1b]0;改标题\x07\x1b[31m红色\x1b[0m的一行\r"], removed: [], chars: 6 },
			}),
			args,
		);
		const lines = hostile.render(40);
		for (const line of lines) expect(line).not.toMatch(/\x1b\]0;|\x1b\[31m|[\r\x07]/);
		expect(lines[1]).toContain("\x1b[38;5;8m");
		expect(textOf(hostile)).toEqual(["▸ edit_tga_md", "  + 红色的一行"]);
	});

	it("note：调用行写内容，没有内容时写编号；结果行写记下了、已有相同的、改了、没有变化、删了，范围按这个对话说本对话", () => {
		const shown = (args: CallArgs, details?: unknown) =>
			textOf(entryView(resultEntry({ name: "note", output: ["……"], details }), argsAre(args)), 60);
		const add = { action: "add", scope: "global", content: "用户的车险 2027-03-15 到期\n第二行" };
		expect(shown(add, { action: "add", id: "n5130", scope: "global", content: "……" })).toEqual([
			"▸ note  用户的车险 2027-03-15 到期…",
			"  记下了 n5130（全局）",
		]);
		expect(shown(add, { action: "add", id: "n5130", scope: "global", duplicate: true })).toEqual([
			"▸ note  用户的车险 2027-03-15 到期…",
			"  已有相同的 n5130，没有再记",
		]);
		const edit = { action: "edit", id: "n5130", content: "换到 B 公司" };
		// 测试的条目都在对话 1。
		expect(shown(edit, { action: "edit", id: "n5130", scope: 1 })).toEqual([
			"▸ note  换到 B 公司",
			"  改了 n5130（本对话）",
		]);
		expect(shown(edit, { action: "edit", id: "n5130", scope: 1, unchanged: true })).toEqual([
			"▸ note  换到 B 公司",
			"  n5130 没有变化",
		]);
		expect(shown({ action: "delete", id: "n5131" }, { action: "delete", id: "n5131", scope: 12 })).toEqual([
			"▸ note  n5131",
			"  删了 n5131（对话 12）",
		]);
		// 拿不到要用的字段时写完成。
		expect(shown({ action: "delete", id: "n5131" }, { action: "delete", id: "n5131" })).toEqual([
			"▸ note  n5131",
			"  完成",
		]);
		expect(shown({ action: "delete", id: "n5131" })).toEqual(["▸ note  n5131", "  完成"]);
	});

	it("附上的笔记：灰色的附上了几条，下面每条一行编号和内容，缩进两格，按宽度截断，去掉控制序列", () => {
		const view = attachedNotesView([
			{ id: "n5130", content: "用户的车险 2027-03-15 到期，打算换一家保险公司" },
			{ id: "h1a2b3c4d", content: "第一行\n第二行\x1b]0;改标题\x07" },
		]);
		expect(textOf(view, 30)).toEqual([
			"  附上了 2 条记忆",
			"  n5130 用户的车险 2027-03-15…",
			"  h1a2b3c4d 第一行 第二行",
		]);
		const lines = view.render(30);
		expect(lines[0]).toContain("\x1b[38;5;8m");
		for (const line of lines) expect(line).not.toMatch(/\x1b\]0;|\x07/);
	});

	it("recall：调用行写关键词，看前后文时写条目几前后；结果行写找到几条笔记、几条消息，看前后文写哪个对话的哪一段", () => {
		const shown = (args: CallArgs, details?: unknown) =>
			textOf(entryView(resultEntry({ name: "recall", output: ["……"], details }), argsAre(args)), 60);
		const search = { action: "search_notes", query: "车险 报价" };
		expect(shown(search, { action: "search_notes", query: "车险 报价", count: 2 })).toEqual([
			"▸ recall  车险 报价",
			"  找到 2 条笔记",
		]);
		expect(shown(search, { action: "search_notes", query: "车险 报价", count: 0 })).toEqual([
			"▸ recall  车险 报价",
			"  没有找到笔记",
		]);
		const history = { action: "search_history", query: "紫金山" };
		expect(shown(history, { action: "search_history", query: "紫金山", count: 3 })).toEqual([
			"▸ recall  紫金山",
			"  找到 3 条消息",
		]);
		expect(shown(history, { action: "search_history", query: "紫金山", count: 0 })).toEqual([
			"▸ recall  紫金山",
			"  没有找到消息",
		]);
		const read = { action: "read_history", entryId: 5123 };
		const stretch = { action: "read_history", entryId: 5123, from: 5101, to: 5140, count: 11 };
		// 测试的条目都在对话 1。
		expect(shown(read, { ...stretch, conversationId: 12 })).toEqual([
			"▸ recall  条目 5123 前后",
			"  对话 12 的条目 5101 到 5140",
		]);
		expect(shown(read, { ...stretch, conversationId: 1 })).toEqual([
			"▸ recall  条目 5123 前后",
			"  本对话的条目 5101 到 5140",
		]);
		expect(shown(read)).toEqual(["▸ recall  条目 5123 前后", "  完成"]);
	});

	it("schedule：调用行写 cron 和内容的第一行、列出、编号；结果行写设好了和下次的时间（这台电脑的时区）、几个定时任务、取消了", () => {
		const shown = (args: CallArgs, details?: unknown) =>
			textOf(entryView(resultEntry({ name: "schedule", output: ["……"], details }), argsAre(args)), 60);
		const next = Date.UTC(2026, 11, 12, 1, 0);
		const { date, weekday, time } = timeParts(next, Intl.DateTimeFormat().resolvedOptions().timeZone);
		// 模型给的内容前面带着换行和空格：调用行照样显示内容的第一行。
		const create = { action: "create", cron: " 0  9 * * * ", content: "\n 给用户写今天的简报：\n查天气。" };
		const created = shown(create, { action: "create", id: "s5200", recurring: true, cron: "0 9 * * *", next });
		expect(created).toEqual([
			"▸ schedule  0 9 * * * 给用户写今天的简报：…",
			`  设好了 s5200，下次 ${date.slice(5)} ${weekday} ${time}`,
		]);
		expect(created[1]).toMatch(/^ {2}设好了 s5200，下次 \d{2}-\d{2} 周[一二三四五六日] \d{2}:\d{2}$/u);
		expect(shown({ action: "list" }, { action: "list", count: 3 })).toEqual(["▸ schedule  列出", "  3 个定时任务"]);
		expect(shown({ action: "list" }, { action: "list", count: 0 })).toEqual(["▸ schedule  列出", "  没有定时任务"]);
		const cancel = { action: "cancel", id: "s5200" };
		expect(shown(cancel, { action: "cancel", id: "s5200", recurring: true, cron: "0 9 * * *" })).toEqual([
			"▸ schedule  s5200",
			"  取消了 s5200",
		]);
		// 拿不到要用的字段时写完成；参数认不出时调用行只写工具名。
		expect(shown({ action: "create", cron: "0 9 * * *" }, { action: "create", id: "s5200" })).toEqual([
			"▸ schedule  0 9 * * *",
			"  完成",
		]);
		expect(shown(cancel, { action: "cancel" })).toEqual(["▸ schedule  s5200", "  完成"]);
		expect(shown({ action: "create" })).toEqual(["▸ schedule", "  完成"]);
		// 出错照常显示原因。
		const failed = resultEntry({
			name: "schedule",
			isError: true,
			diagnostics: [
				{ severity: "error", message: "定时任务最多 50 个，现在已经有 50 个；先用 list 看看，取消不用的" },
			],
		});
		expect(textOf(entryView(failed, argsAre(create)), 80)).toEqual([
			"▸ schedule  0 9 * * * 给用户写今天的简报：…",
			"  出错：定时任务最多 50 个，现在已经有 50 个；先用 list 看看，取消不用的",
		]);
	});

	it("bash 在后台跑：调用行在工具名后面标后台，结果行写后台命令开始跑了；超时超过 600 秒转后台的看结果的 details", () => {
		const started = {
			background: true,
			id: "b5300",
			log: "/tmp/tga-bg/b5300.log",
			timeoutSeconds: 7200,
		};
		const output = ["后台命令 b5300 开始跑了，最多跑 2 小时；……\n输出写在 /tmp/tga-bg/b5300.log，随时可以读。"];
		const shown = (args: CallArgs, details?: unknown) =>
			textOf(entryView(resultEntry({ name: "bash", output, details }), argsAre(args)), 60);
		expect(
			shown({ command: "python train.py --epochs 50", run_in_background: true, timeout: 7200 }, started),
		).toEqual(["▸ bash 后台  python train.py --epochs 50", "  后台命令 b5300 开始跑了"]);
		expect(shown({ command: "python train.py", timeout: 7200 }, started)).toEqual([
			"▸ bash 后台  python train.py",
			"  后台命令 b5300 开始跑了",
		]);
		// 满了出错：调用行照样标后台，下面是输出的最后几行和红色的原因。
		const failed = resultEntry({
			name: "bash",
			isError: true,
			diagnostics: [{ severity: "error", message: "后台命令最多同时跑 10 条，现在已经有 10 条：" }],
		});
		expect(textOf(entryView(failed, argsAre({ command: "sleep 30", run_in_background: true })), 60)).toEqual([
			"▸ bash 后台  sleep 30",
			"  （没有输出）",
			"  出错：后台命令最多同时跑 10 条，现在已经有 10 条：",
		]);
		// 正在运行时只看参数。
		const view = new LiveToolsView();
		view.update(
			stateWith({ docs: { "pi.live": { tools: [{ callId: "c1", name: "bash", status: "pending" }] } } }),
			() => ({
				command: "make",
				run_in_background: true,
			}),
		);
		expect(textOf(view)).toEqual(["▸ bash 后台  make", "  等待中"]);
	});

	it("subagent：调用行写派、发给、停和编号（派的还在执行时先不写编号）；结果行写派出了、发给了、停了", () => {
		const shown = (args: CallArgs, details?: unknown) =>
			textOf(entryView(resultEntry({ name: "subagent", output: ["……"], details }), argsAre(args)), 60);
		const spawn = { action: "spawn", task: "\n 查三家公司的车险报价\n整理成表格" };
		expect(shown(spawn, { action: "spawn", id: "a5400", conversationId: 5400 })).toEqual([
			"▸ subagent  派 a5400：查三家公司的车险报价…",
			"  派出了 a5400",
		]);
		expect(shown({ action: "send", id: "5400", message: "再查续保折扣" }, { action: "send", id: "a5400" })).toEqual([
			"▸ subagent  发给 a5400：再查续保折扣",
			"  发给了 a5400",
		]);
		expect(shown({ action: "stop", id: "a5400" }, { action: "stop", id: "a5400", stopped: true })).toEqual([
			"▸ subagent  停 a5400",
			"  停了 a5400",
		]);
		expect(shown({ action: "stop", id: "a5400" }, { action: "stop", id: "a5400", stopped: false })).toEqual([
			"▸ subagent  停 a5400",
			"  a5400 现在没在做事",
		]);
		// 拿不到要用的字段时写完成；参数认不出时调用行只写工具名。
		expect(shown({ action: "stop", id: "5400" })).toEqual(["▸ subagent  停 a5400", "  完成"]);
		expect(shown({ action: "wait" })).toEqual(["▸ subagent", "  完成"]);
		// 出错：调用行只看参数，派的没有编号。
		const failed = resultEntry({
			name: "subagent",
			isError: true,
			diagnostics: [{ severity: "error", message: "这个对话同时在干活的子 agent 最多 10 个，现在已经有 10 个：" }],
		});
		expect(textOf(entryView(failed, argsAre(spawn)), 80)).toEqual([
			"▸ subagent  派：查三家公司的车险报价…",
			"  出错：这个对话同时在干活的子 agent 最多 10 个，现在已经有 10 个：",
		]);
		// 正在运行：派的还没有编号，发、停照参数写。
		const view = new LiveToolsView();
		const calls: Record<string, CallArgs> = { c1: spawn, c2: { action: "send", id: "a5400", message: "追问" } };
		view.update(
			stateWith({
				docs: {
					"pi.live": {
						tools: [
							{ callId: "c1", name: "subagent", status: "running" },
							{ callId: "c2", name: "subagent", status: "pending" },
						],
					},
				},
			}),
			(callId) => calls[callId],
		);
		expect(textOf(view)).toEqual([
			"▸ subagent  派：查三家公司的车险报价…",
			"  运行中",
			"",
			"▸ subagent  发给 a5400：追问",
			"  等待中",
		]);
	});

	it("worker（C-1 的 6.8）：调用行写新建、发给、停、列出和哪个 worker，改了标题时接改名；备注在下面每栏一行；结果不另起一行", () => {
		const shown = (args: CallArgs, details?: unknown) =>
			textOf(entryView(resultEntry({ name: "worker", output: ["……"], details }), argsAre(args)), 60);
		const created = { action: "new", id: 14, title: "寿险" };
		expect(
			shown(
				{ action: "new", title: "寿险", scope: " 只管寿险\n那一件 ", background: "和 #12 车险是同一家" },
				created,
			),
		).toEqual(["▸ worker  新建 #14《寿险》", "  范围：只管寿险 那一件", "  背景：和 #12 车险是同一家"]);
		expect(shown({ action: "send", id: "12" }, { action: "send", id: 12, title: "车险" })).toEqual([
			"▸ worker  发给 #12《车险》",
		]);
		// 改了标题：先写原来的，再写改成的。只有空白的备注当作没写。
		const renamed = { action: "send", id: 12, title: "成都出差", renamedFrom: "车险" };
		expect(shown({ action: "send", id: 12, title: "成都出差", scope: "  " }, renamed)).toEqual([
			"▸ worker  发给 #12《车险》，改名《成都出差》",
		]);
		// /new 建的 worker 还没有消息时没有标题，只写编号。停的不列备注。
		expect(
			shown({ action: "stop", id: "#15", scope: "不列" }, { action: "stop", id: 15, title: "", stopped: false }),
		).toEqual(["▸ worker  停 #15"]);
		expect(shown({ action: "stop", id: "12" }, { action: "stop", id: 12, title: "车险", stopped: true })).toEqual([
			"▸ worker  停 #12《车险》",
		]);
		expect(shown({ action: "list" }, { action: "list", count: 3 })).toEqual(["▸ worker  列出"]);
		expect(shown({ action: "wait" })).toEqual(["▸ worker"]);
		// 找不到参数（回答条目还没加载）：动作和编号、标题都看结果的 details。
		const unloaded = resultEntry({ name: "worker", details: { action: "send", id: 12, title: "车险" } });
		expect(textOf(entryView(unloaded))).toEqual(["▸ worker  发给 #12《车险》"]);
		// 出错：调用行只看参数，备注照列，下面一行红色的原因。
		const failed = resultEntry({
			name: "worker",
			isError: true,
			diagnostics: [{ severity: "error", message: "没有 worker #99；现有的见最后的卡片，或者用 list 查" }],
		});
		expect(textOf(entryView(failed, argsAre({ action: "send", id: "# 99", background: "接着上次" })), 80)).toEqual([
			"▸ worker  发给 #99",
			"  背景：接着上次",
			"  出错：没有 worker #99；现有的见最后的卡片，或者用 list 查",
		]);
		expect(textOf(entryView(failed, argsAre({ action: "new" })), 80)[0]).toBe("▸ worker  新建");
		// 正在运行：新建写参数里的标题，发、停写参数里的编号（给成数字的也是）。
		const view = new LiveToolsView();
		const calls: Record<string, CallArgs> = { c1: { action: "new", title: "寿险" }, c2: { action: "stop", id: 12 } };
		const tools = [
			{ callId: "c1", name: "worker", status: "running" },
			{ callId: "c2", name: "worker", status: "pending" },
		];
		view.update(stateWith({ docs: { "pi.live": { tools } } }), (callId) => calls[callId]);
		expect(textOf(view)).toEqual(["▸ worker  新建《寿险》", "  运行中", "", "▸ worker  停 #12", "  等待中"]);
	});

	it("edit_tga_md 出错和正在运行：和其他工具一样，红色的原因，灰色的运行中，调用行都不写参数", () => {
		const reason = "第 1 处修改的 oldText 在 TGA.md 里找不到";
		const failed = entryView(
			resultEntry({ name: "edit_tga_md", isError: true, diagnostics: [{ severity: "error", message: reason }] }),
			argsAre({ path: "TGA.md", edits: [] }),
		);
		expect(textOf(failed, 80)).toEqual(["▸ edit_tga_md", `  出错：${reason}`]);
		expect(failed.render(80)[1]).toContain("\x1b[38;5;1m");

		const view = new LiveToolsView();
		const running = [{ callId: "c1", name: "edit_tga_md", status: "running" }];
		view.update(stateWith({ docs: { "pi.live": { tools: running } } }), () => ({ path: "TGA.md", edits: [] }));
		expect(textOf(view)).toEqual(["▸ edit_tga_md", "  运行中"]);
	});

	it("回答里的工具调用块不显示，调用之前的文字照常显示", () => {
		const view = entryView(
			answerEntry([
				{ type: "text", text: "我来看看" },
				{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
			]),
		);
		expect(textOf(view)).toEqual(["我来看看"]);
	});

	it("正在运行的调用：等待中，运行中，bash 显示已有输出的最后几行；完成的不显示", () => {
		const view = new LiveToolsView();
		const calls: Record<string, CallArgs> = { c2: { command: "seq 6" }, c3: { path: "a.txt" } };
		const tools = (slots: unknown[]) => stateWith({ docs: { "pi.live": { tools: slots } } });
		view.update(
			tools([
				{ callId: "c1", name: "write", status: "done" },
				{ callId: "c2", name: "bash", status: "running", output: "1\n2\n3\n4\n5\n6\n" },
				{ callId: "c3", name: "read", status: "pending" },
			]),
			(callId) => calls[callId],
		);
		expect(textOf(view)).toEqual([
			"▸ bash  seq 6",
			"  2",
			"  3",
			"  4",
			"  5",
			"  6",
			"",
			"▸ read  a.txt",
			"  等待中",
		]);

		view.update(
			tools([
				{ callId: "c2", name: "bash", status: "running" },
				{ callId: "c3", name: "read", status: "running" },
			]),
			(callId) => calls[callId],
		);
		expect(textOf(view)).toEqual(["▸ bash  seq 6", "  运行中", "", "▸ read  a.txt", "  运行中"]);

		// 网页工具和读、写、编辑一样只写运行中，调用行写查询和网址。
		const web: Record<string, CallArgs> = { c4: { query: "测试网页" }, c5: { url: "https://example.org/" } };
		view.update(
			tools([
				{ callId: "c4", name: "web_search", status: "running", output: "不显示" },
				{ callId: "c5", name: "web_fetch", status: "pending" },
			]),
			(callId) => web[callId],
		);
		expect(textOf(view)).toEqual([
			"▸ web_search  测试网页",
			"  运行中",
			"",
			"▸ web_fetch  https://example.org/",
			"  等待中",
		]);

		view.update(stateWith({ docs: {} }), (callId) => calls[callId]);
		expect(textOf(view)).toEqual([]);
	});
});

describe("正在生成的回答", () => {
	it("每次更新复用已有的 Markdown 组件，只换文字；没有回答时什么也不显示", () => {
		const answer = new AnswerView();
		answer.update({ content: [{ type: "text", text: "正在" }] });
		const [markdown] = answer.children;
		answer.update({ content: [{ type: "text", text: "正在生成" }] });
		expect(answer.children[0]).toBe(markdown);
		expect(textOf(answer)).toEqual(["正在生成"]);
		answer.update(undefined);
		expect(textOf(answer)).toEqual([]);
	});

	it("从 pi.live 里取出正在生成的回答", () => {
		const live = {
			run: { taskId: 1, inputs: [1], turns: 0 },
			generation: { attempt: 1, message: { content: [{ type: "text", text: "一半" }] } },
		};
		expect(liveAnswer(stateWith({ docs: { "pi.live": live } }))?.content).toEqual([{ type: "text", text: "一半" }]);
		expect(liveAnswer(stateWith({ docs: {} }))).toBeUndefined();
		expect(liveAnswer(stateWith({}))).toBeUndefined();
	});
});

describe("排队和待发的消息", () => {
	/** 排队区显示 state 时，按 width 渲染出的各行。 */
	function queueOf(state: ConnectionState, width = 40): string[] {
		const view = new QueueView();
		view.update(state);
		return textOf(view, width);
	}

	/** 只有一条待发消息 text 的状态。 */
	function waiting(text: string): ConnectionState {
		return stateWith({ docs: {}, pending: [{ requestId: "r-1", text, status: "waiting" }] });
	}

	it("先列收件箱里排队的用户消息，再列待发列表；直接写入条目的提交不算", () => {
		const state = stateWith({
			docs: {
				"pi.inbox": {
					items: [
						{ id: 5, mode: "steer", content: "排队的一条" },
						{ id: 6, mode: "write", entry: { kind: "test.note" } },
					],
				},
			},
			pending: [
				{ requestId: "r-1", text: "已经发出", status: "unconfirmed" },
				{ requestId: "r-2", text: "还没发出", status: "waiting" },
			],
		});
		expect(queueOf(state)).toEqual(["排队中：排队的一条", "等待发送：已经发出", "等待发送：还没发出"]);
		expect(queueOf(stateWith({ docs: {} }))).toEqual([]);
	});

	it("长消息折叠：每条最多显示 3 行，多了写还有几行；按屏幕上显示的行数算；每行都是灰色", () => {
		// 30 行的消息：每条单独折叠，后面的消息照常显示。
		const log = Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 行`).join("\n");
		const state = stateWith({
			docs: { "pi.inbox": { items: [{ id: 5, mode: "steer", content: log }] } },
			pending: [{ requestId: "r-1", text: "短的一条", status: "waiting" }],
		});
		expect(queueOf(state)).toEqual(["排队中：第 1 行", "第 2 行", "第 3 行", "……还有 27 行", "等待发送：短的一条"]);
		// "……还有 N 行"也是灰色。
		const view = new QueueView();
		view.update(state);
		for (const line of view.render(40)) expect(line).toContain("\x1b[38;5;8m");

		// 没有换行的长文字按宽度折行以后算：20 列宽时 45 个汉字连同"等待发送："折成 5 行。
		expect(queueOf(waiting("长".repeat(45)), 20)).toEqual([
			"等待发送：长长长长长",
			"长".repeat(10),
			"长".repeat(10),
			"……还有 2 行",
		]);
		// 正好 3 行时不折叠。
		expect(queueOf(waiting("长".repeat(25)), 20)).toEqual(["等待发送：长长长长长", "长".repeat(10), "长".repeat(10)]);
	});

	it("宽度变了重新折行；消息变了重新显示", () => {
		const view = new QueueView();
		view.update(waiting("长".repeat(45)));
		expect(textOf(view, 20)).toHaveLength(4);
		expect(textOf(view, 120)).toEqual([`等待发送：${"长".repeat(45)}`]);
		view.update(stateWith({ docs: {} }));
		expect(textOf(view, 120)).toEqual([]);
	});
});

describe("状态栏", () => {
	const docs = {
		"pi.live": { run: { taskId: 1, inputs: [1], turns: 0 } },
		"pi.inbox": { items: [{ id: 2, mode: "steer", content: "第二条" }] },
		"pi.agent": { model: { provider: "faux", modelId: "faux-1" } },
	};

	it("连接状态、当前对话编号、忙闲、排队数和当前模型", () => {
		expect(plain(statusText(stateWith({ status: "connecting" })))).toEqual(["连接中 · #1"]);
		expect(plain(statusText(stateWith({ docs })))).toEqual(["已连接 · #1 · 回答中 · 排队 1 · faux/faux-1"]);
		expect(
			plain(statusText(stateWith({ status: "reconnecting", conversationId: 41, docs: { "pi.live": {} } }))),
		).toEqual(["重连中 · #41 · 空闲"]);
	});

	it("失败原因另起一行：连接层的失败优先，其次是等待重试的模型请求，再次是上一次 run 的失败；自己中止的不算", () => {
		const failed = { runFailure: { taskId: 1, inputs: [1], reason: "model_error", detail: "401 Unauthorized" } };
		const retrying = { ...failed, generation: { attempt: 2, retry: { at: 0, error: "连接超时" } } };
		const lines = (state: ConnectionState) => plain(statusText(state)).slice(1);

		expect(lines(stateWith({ docs: { "pi.live": failed } }))).toEqual(["模型出错：401 Unauthorized"]);
		expect(lines(stateWith({ docs: { "pi.live": retrying } }))).toEqual(["模型请求失败，稍后重试：连接超时"]);
		expect(lines(stateWith({ docs: { "pi.live": retrying }, error: "发送失败：后端内部错误" }))).toEqual([
			"发送失败：后端内部错误",
		]);
		expect(
			lines(stateWith({ docs: { "pi.live": { runFailure: { ...failed.runFailure, reason: "aborted" } } } })),
		).toEqual([]);
		expect(
			lines(
				stateWith({ docs: { "pi.live": { runFailure: { taskId: 1, inputs: [1], reason: "nothing_to_answer" } } } }),
			),
		).toEqual(["没有需要回答的内容"]);
		expect(lines(stateWith({ status: "rejected", error: "令牌被拒绝：……" }))).toEqual(["令牌被拒绝：……"]);
	});

	it("没连上时显示连不上的原因：排在操作的提示之后、断线前的模型失败之前；连上以后不显示", () => {
		const failed = { runFailure: { taskId: 1, inputs: [1], reason: "model_error", detail: "401 Unauthorized" } };
		const reason = "连不上后端（ws://127.0.0.1:17420）：连接被拒绝（ECONNREFUSED）";
		const lines = (state: ConnectionState) => plain(statusText(state)).slice(1);

		expect(lines(stateWith({ status: "reconnecting", connectFailure: reason, docs: { "pi.live": failed } }))).toEqual(
			[reason],
		);
		expect(lines(stateWith({ status: "connecting", connectFailure: reason }))).toEqual([reason]);
		expect(
			lines(
				stateWith({ status: "reconnecting", connectFailure: reason, error: "不确定是否已经新建，用 /list 看看" }),
			),
		).toEqual(["不确定是否已经新建，用 /list 看看"]);
		expect(lines(stateWith({ status: "connected", connectFailure: reason, docs: { "pi.live": failed } }))).toEqual([
			"模型出错：401 Unauthorized",
		]);
	});

	it("当前对话的用量接在模型后面：token 数和估算的费用；费用为 0 时只写 token，还没有用量时不写", () => {
		const agent = { model: { provider: "deepseek", modelId: "deepseek-flash" } };
		const line = (ledger: unknown) =>
			plain(statusText(stateWith({ docs: { "pi.live": {}, "pi.agent": agent, "pi.usage": ledger } })));
		// 模型和工具两部分都算，token 数是输入、输出、缓存读、缓存写之和：300k + 35k + 800k + 100k + 90k 个，
		// 费用 0.137 + 0.0024。少算工具或缓存写都会变成 1.2M。
		const priced = {
			models: { "deepseek/deepseek-flash": usage(300_000, 35_000, 800_000, 100_000, 0.137) },
			tools: { web_fetch: usage(90_000, 0, 0, 0, 0.0024) },
		};
		expect(line(priced)).toEqual(["已连接 · #1 · 空闲 · deepseek/deepseek-flash · 1.3M token · 约 $0.139"]);
		// 自定义厂商的模型费用记为 0：只写 token。
		const unpriced = { models: { "my-proxy/model-a": usage(1200, 300, 0, 0, 0) }, tools: {} };
		expect(line(unpriced)).toEqual(["已连接 · #1 · 空闲 · deepseek/deepseek-flash · 1.5k token"]);
		expect(line({ models: {}, tools: {} })).toEqual(["已连接 · #1 · 空闲 · deepseek/deepseek-flash"]);
	});

	it("回答出错结束、后面还排着用户消息时，出错原因后面接一句提示；直接写入的不算，自己中止的、正在回答的不接", () => {
		const runFailure = { taskId: 1, inputs: [1], reason: "model_error", detail: "429 Too Many Requests" };
		const steer = { id: 2, mode: "steer", content: "第二条" };
		const followUp = { id: 3, mode: "followUp", content: "［定时任务 s5200，周期，原定 2026-12-12 周六 09:00］" };
		const write = { id: 4, mode: "write", entry: {} };
		const lines = (live: unknown, items: unknown[]) =>
			plain(statusText(stateWith({ docs: { "pi.live": live, "pi.inbox": { items } } }))).slice(1);

		expect(lines({ runFailure }, [steer, followUp, write])).toEqual([
			"模型出错：429 Too Many Requests；还有 2 条排着的消息没回答，发一条新消息会接着回答它们，按 Esc 撤回",
		]);
		expect(lines({ runFailure }, [write])).toEqual(["模型出错：429 Too Many Requests"]);
		expect(lines({ runFailure }, [])).toEqual(["模型出错：429 Too Many Requests"]);
		expect(lines({ runFailure: { ...runFailure, reason: "aborted" } }, [steer])).toEqual([]);
		const running = { run: { taskId: 5, inputs: [5], turns: 0 }, runFailure };
		expect(lines(running, [steer])).toEqual(["模型出错：429 Too Many Requests"]);
	});

	it("界面自己的提示占用失败原因那一行，盖住失败原因：error 是红色，notice 是灰色", () => {
		const failed = stateWith({ error: "发送失败：后端内部错误" });
		const usage = statusText(failed, { text: "用法：/new（不带参数）", tone: "error" });
		expect(plain(usage)).toEqual(["已连接 · #1", "用法：/new（不带参数）"]);
		expect(usage.split("\n")[1]).toBe("\x1b[38;5;1m用法：/new（不带参数）\x1b[39m");
		const notice = statusText(failed, { text: "已添加厂商 deepseek，用 /model 切换", tone: "notice" });
		expect(notice.split("\n")[1]).toBe("\x1b[38;5;8m已添加厂商 deepseek，用 /model 切换\x1b[39m");
	});
});

describe("用量的写法", () => {
	it("token 数照 pi 的写法：原数、一位小数的 k、整数的 k、一位小数的 M、整数的 M；四舍五入进位的用下一档", () => {
		const counts = [
			0, 999, 1000, 1234, 9949, 9950, 12_345, 999_499, 999_500, 1_234_567, 9_949_999, 9_950_000, 12_345_678,
		];
		expect(counts.map(tokenText)).toEqual([
			"0",
			"999",
			"1.0k",
			"1.2k",
			"9.9k",
			"10k",
			"12k",
			"999k",
			"1.0M",
			"1.2M",
			"9.9M",
			"10M",
			"12M",
		]);
	});

	it('费用写三位小数，前面写"约 $"', () => {
		expect(costText(0.1374)).toBe("约 $0.137");
		expect(costText(0.0004)).toBe("约 $0.000");
		expect(costText(12)).toBe("约 $12.000");
	});
});

describe("对话列表", () => {
	const minute = 60_000;
	const hour = 60 * minute;
	const day = 24 * hour;
	const now = new Date(2026, 11, 6, 12).getTime();

	it("每行：编号和标题；说明依次是当前、回答中、最近活动时间，没有的项不写", () => {
		const summary = { conversationId: 41, title: "帮我看看", lastActivity: now - 5 * minute, busy: true };
		expect(conversationItem(summary, 41, now)).toEqual({
			value: "41",
			label: "#41  帮我看看",
			description: "当前 · 回答中 · 5 分钟前",
		});
		expect(conversationItem({ ...summary, busy: false }, 1, now).description).toBe("5 分钟前");
		// 还没有消息的对话：标题写"（还没有消息）"，不是当前对话时没有说明。
		const empty = { conversationId: 3, title: "", busy: false };
		expect(conversationItem(empty, 1, now)).toEqual({ value: "3", label: "#3  （还没有消息）" });
		expect(conversationItem(empty, 3, now).description).toBe("当前");
	});

	it("最近活动时间：刚刚、几分钟前、几小时前、几天前，超过 30 天写日期", () => {
		expect(ago(now - minute + 1, now)).toBe("刚刚");
		expect(ago(now + hour, now)).toBe("刚刚");
		expect(ago(now - minute, now)).toBe("1 分钟前");
		expect(ago(now - hour + 1, now)).toBe("59 分钟前");
		expect(ago(now - hour, now)).toBe("1 小时前");
		expect(ago(now - day + 1, now)).toBe("23 小时前");
		expect(ago(now - day, now)).toBe("1 天前");
		expect(ago(now - 31 * day + 1, now)).toBe("30 天前");
		// 日期按本地时间写，月和日补足两位。
		expect(ago(now - 31 * day, now)).toBe("2026-11-05");
		expect(ago(new Date(2025, 1, 3, 9).getTime(), now)).toBe("2025-02-03");
	});
});

describe("模型列表", () => {
	const flash = { provider: "deepseek", modelId: "deepseek-flash" };
	const claude = { provider: "openrouter", modelId: "anthropic/claude-x" };

	it("当前模型取自 pi.agent；还没有视图或没有记模型时没有", () => {
		expect(currentModel(stateWith({ docs: { "pi.agent": { model: flash } } }))).toEqual(flash);
		expect(currentModel(stateWith({ docs: { "pi.agent": {} } }))).toBeUndefined();
		expect(currentModel(stateWith({}))).toBeUndefined();
	});

	it("每行是厂商/模型，当前模型的说明是当前；value 是序号", () => {
		expect(modelItem(flash, 0, flash)).toEqual({ value: "0", label: "deepseek/deepseek-flash", description: "当前" });
		expect(modelItem(claude, 7, flash)).toEqual({ value: "7", label: "openrouter/anthropic/claude-x" });
		expect(modelItem(claude, 1, undefined)).toEqual({ value: "1", label: "openrouter/anthropic/claude-x" });
		// 厂商和模型都一样才算同一个。
		expect(modelItem({ provider: "deepseek", modelId: "deepseek-v4-pro" }, 2, flash).description).toBeUndefined();
		expect(modelItem({ provider: "proxy", modelId: "deepseek-flash" }, 3, flash).description).toBeUndefined();
	});

	it("models.json 的问题：第一行说明仍在用上次读成功的配置，每个问题一行；放在状态栏时每行都是红字", () => {
		const text = problemsText(["/providers/a/apiKey：不能为空", "/providers/b：不符合要求"]);
		expect(text).toBe(
			"models.json 有问题，仍在用上次读成功的配置：\n  /providers/a/apiKey：不能为空\n  /providers/b：不符合要求",
		);
		const lines = new Text(statusText(stateWith({ error: text })), 0, 0).render(80);
		expect(lines.slice(1).map((line) => stripTerminalSequences(line).trimEnd())).toEqual(text.split("\n"));
		// 红色是调色板的 1 号色；折行和换行以后每行开头都重新加上。
		for (const line of lines.slice(1)) expect(line.startsWith("\x1b[38;5;1m")).toBe(true);
	});
});

/**
 * 带终端控制序列的一行字：改窗口标题（OSC 0）、写剪贴板（OSC 52）、少见的颜色组合、清屏、
 * pi-tui 认不出的重置终端（ESC c）、响铃和回车符。显示出来应当是 SHOWN_LINE。
 */
const HOSTILE_LINE = "甲\x1b]0;改标题\x07\x1b]52;c;aGk=\x07\x1b[5;31;47m乙\x1b[2J\x1bc丙\x07丁\r戊";
const SHOWN_LINE = "甲乙 c丙 丁 戊";
/** 两行：第一行带控制序列，第二行是普通文字。 */
const HOSTILE = `${HOSTILE_LINE}\n第二行`;

/** 渲染出的文字里没有 HOSTILE_LINE 带进来的控制序列：没有那个颜色组合；去掉界面自己加的颜色以后，除了换行没有别的控制字符。 */
function expectClean(rendered: string): void {
	expect(rendered).not.toContain("\x1b[5;31;47m");
	expect(rendered.replace(/\x1b\[[0-9;]*m/g, "")).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
}

describe("来自后端的文字", () => {
	it("用户消息、回答的思考和正文、回答的出错原因、其他种类的种类名：去掉终端控制序列，换行保留", () => {
		const user = entryView(userEntry(HOSTILE));
		expectClean(user.render(40).join("\n"));
		expect(textOf(user)).toEqual([`› ${SHOWN_LINE}`, "  第二行"]);

		const answer = entryView(
			answerEntry(
				[
					{ type: "thinking", thinking: HOSTILE },
					{ type: "text", text: HOSTILE },
				],
				"error",
				HOSTILE,
			),
		);
		expectClean(answer.render(40).join("\n"));
		expect(textOf(answer)).toEqual([SHOWN_LINE, "第二行", "", SHOWN_LINE, "第二行", `出错：${SHOWN_LINE}`, "第二行"]);
		// 只有控制序列的一段，去掉以后是空的，不显示。
		const empty = entryView(
			answerEntry([
				{ type: "text", text: "\x1b]0;改标题\x07\x07" },
				{ type: "text", text: "答案" },
			]),
		);
		expect(textOf(empty)).toEqual(["答案"]);

		const other = entryView(entry("test\x1b]0;改标题\x07.note"));
		expectClean(other.render(40).join("\n"));
		expect(textOf(other)).toEqual(["test.note"]);
	});

	it("排队和待发的消息，状态栏里的模型名、失败原因、提示和 models.json 的问题：去掉终端控制序列，换行保留", () => {
		const queue = new QueueView();
		queue.update(
			stateWith({
				docs: { "pi.inbox": { items: [{ id: 5, mode: "steer", content: HOSTILE }] } },
				pending: [{ requestId: "r-1", text: HOSTILE, status: "waiting" }],
			}),
		);
		expectClean(queue.render(80).join("\n"));
		expect(textOf(queue, 80)).toEqual([`排队中：${SHOWN_LINE}`, "第二行", `等待发送：${SHOWN_LINE}`, "第二行"]);

		const model = { provider: "代理\x1b]0;改标题\x07", modelId: HOSTILE_LINE };
		const failed = statusText(stateWith({ docs: { "pi.agent": { model } }, error: HOSTILE }));
		expectClean(failed);
		expect(plain(failed)).toEqual([`已连接 · #1 · 空闲 · 代理/${SHOWN_LINE}`, SHOWN_LINE, "第二行"]);

		const notice = statusText(stateWith({}), { text: HOSTILE, tone: "notice" });
		expectClean(notice);
		expect(plain(notice)).toEqual(["已连接 · #1", SHOWN_LINE, "第二行"]);
		const problems = statusText(stateWith({}), { text: problemsText([HOSTILE_LINE]), tone: "error" });
		expectClean(problems);
		expect(plain(problems)).toEqual([
			"已连接 · #1",
			"models.json 有问题，仍在用上次读成功的配置：",
			`  ${SHOWN_LINE}`,
		]);
	});

	it("回报条目的标题、原话、回答、起因的编号和没答成的原因，worker 调用行的标题和备注：去掉终端控制序列", () => {
		const time = timeParts(0, Intl.DateTimeFormat().resolvedOptions().timeZone).time;
		const input = entryView(
			reportEntry("tga.worker-input", { worker: 12, title: HOSTILE_LINE, entry: 3, text: HOSTILE }, 0),
		);
		expectClean(input.render(80).join("\n"));
		expect(textOf(input, 80)).toEqual([`› ${SHOWN_LINE}`, "  第二行", `▸ worker  发给 #12《${SHOWN_LINE}》`]);

		const data = { worker: 12, title: HOSTILE, answer: 4, cause: "schedule", causeId: HOSTILE_LINE, text: HOSTILE };
		const answer = entryView(reportEntry("tga.worker-answer", data, 0));
		expectClean(answer.render(80).join("\n"));
		expect(textOf(answer, 80)).toEqual([
			`#12 ${SHOWN_LINE} 第二行 · ${time} · 定时任务 ${SHOWN_LINE}`,
			`  ${SHOWN_LINE}`,
			"  第二行",
		]);

		const failed = entryView(
			reportEntry("tga.worker-failed", { worker: 13, title: HOSTILE_LINE, reason: HOSTILE }, 0),
		);
		expectClean(failed.render(80).join("\n"));
		expect(textOf(failed, 80)).toEqual([`#13 ${SHOWN_LINE} · ${time} · 没答成：${SHOWN_LINE} 第二行`]);

		const details = { action: "send", id: 12, title: HOSTILE_LINE, renamedFrom: HOSTILE };
		const call = entryView(resultEntry({ name: "worker", details }), argsAre({ action: "send", scope: HOSTILE }));
		expectClean(call.render(80).join("\n"));
		expect(textOf(call, 80)).toEqual([
			`▸ worker  发给 #12《${SHOWN_LINE} 第二行》，改名《${SHOWN_LINE}》`,
			`  范围：${SHOWN_LINE} 第二行`,
		]);
	});

	it("对话列表的标题、模型列表的每一项：去掉终端控制序列", () => {
		const item = conversationItem({ conversationId: 3, title: HOSTILE_LINE, busy: false }, 1, 0);
		expect(item.label).toBe(`#3  ${SHOWN_LINE}`);
		const model = modelItem({ provider: "代理\x1b]0;改标题\x07", modelId: HOSTILE_LINE }, 0, undefined);
		expect(model.label).toBe(`代理/${SHOWN_LINE}`);
	});
});
