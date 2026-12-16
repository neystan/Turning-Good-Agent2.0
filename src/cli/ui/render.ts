// CLI 界面的显示规则：对话条目、正在生成的回答、工具调用、排队和待发的消息、状态栏、对话列表和模型列表各显示成什么样。
// 这里只把数据变成 pi-tui 的组件或文字，不碰终端。颜色只用终端调色板里的 16 色，跟着终端的深色或浅色主题走。
import type {
	AgentState,
	EntryRecord,
	InboxState,
	LiveState,
	RunFailure,
	ToolDiagnostic,
	UsageState,
} from "@earendil-works/pi-durable";
import {
	type Component,
	Container,
	type EditorTheme,
	indexedColor,
	Markdown,
	type MarkdownTheme,
	replaceControlCharacters,
	type SelectItem,
	Spacer,
	stripTerminalSequences,
	styleText,
	Text,
	type TextStyle,
	truncateToWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
	BACKGROUND_LABEL,
	type BackgroundBashDetails,
	type McpDetails,
	type NoteDetails,
	type RecallDetails,
	SCOPE_LABEL,
	type ScheduleDetails,
	type SubagentDetails,
	type TgaMdDetails,
	type WebFetchDetails,
	type WebSearchDetails,
	WORKER_ANSWER_ENTRY,
	WORKER_FAILED_ENTRY,
	WORKER_INPUT_ENTRY,
	type WorkerAnswerData,
	type WorkerDetails,
	type WorkerFailedData,
	type WorkerInputData,
} from "../../protocol/details.ts";
import type { ConversationSummary, ModelRef } from "../../protocol/messages.ts";
import { timeParts } from "../../shared/time-parts.ts";
import type { ConnectionState, ConnectionStatus } from "../connection.ts";

/** 返回一个给文字加样式的函数。只用调色板序号表示的颜色，所以按 256 色输出即可。 */
function paint(style: TextStyle): (text: string) => string {
	return (text) => styleText(text, style, "256color");
}

/** 灰色：次要的文字，比如状态栏、说明和输入框里的占位文字。 */
export const gray = paint({ fg: indexedColor(8) });
const red = paint({ fg: indexedColor(1) });
const accent = paint({ fg: indexedColor(6), bold: true });

const MARKDOWN_THEME: MarkdownTheme = {
	heading: paint({ fg: indexedColor(6), bold: true }),
	link: paint({ fg: indexedColor(4), underline: true }),
	linkUrl: gray,
	code: paint({ fg: indexedColor(3) }),
	codeBlock: (text) => text,
	codeBlockBorder: gray,
	quote: paint({ italic: true }),
	quoteBorder: gray,
	hr: gray,
	listBullet: paint({ fg: indexedColor(6) }),
	bold: paint({ bold: true }),
	italic: paint({ italic: true }),
	strikethrough: paint({ strikethrough: true }),
	underline: paint({ underline: true }),
};

/** 输入框的样式。命令菜单和对话列表都用其中的 selectList：选中的一行用强调色，说明用灰色。 */
export const EDITOR_THEME: EditorTheme = {
	borderColor: gray,
	selectList: {
		selectedPrefix: accent,
		selectedText: accent,
		description: gray,
		scrollInfo: gray,
		noMatch: gray,
	},
};

/** 工具调用的参数：按调用编号从回答条目里找到的。 */
export type CallArgs = Readonly<Record<string, unknown>>;

/** 按调用编号找工具调用的参数；找不到时为 undefined。 */
export type ArgsLookup = (callId: string) => CallArgs | undefined;

/** 工具的输出最多显示最后几行。 */
const TAIL_LINES = 5;

/** 一个条目显示成的组件。工具结果的调用行要写参数，用 argsOf 按调用编号去找。 */
export function entryView(entry: EntryRecord, argsOf: ArgsLookup = () => undefined): Component {
	const message = entry.model?.[0];
	switch (entry.kind) {
		case "pi.user":
			return new UserText(message?.role === "user" ? inputText(message.content) : "");
		case "pi.assistant": {
			const answer = new AnswerView();
			if (message?.role === "assistant") answer.update(message);
			return answer;
		}
		case "pi.compaction":
			return note("已压缩较早的内容");
		case "pi.system":
			return note("系统提示已更新");
		case "pi.reset":
			return note("开始了新的上下文");
		case "pi.tool-result":
			return message?.role === "toolResult" ? toolResultView(entry, message, argsOf) : note(entry.kind);
		case WORKER_INPUT_ENTRY:
		case WORKER_ANSWER_ENTRY:
		case WORKER_FAILED_ENTRY:
			return reportView(entry);
		default:
			// 其他种类只显示种类名。
			return note(entry.kind);
	}
}

/**
 * 工具输出和参数里的文字按行拆开，每行只留可以安全显示的字符：先去掉终端控制序列，制表符换成空格，
 * 再把剩下的控制字符（比如进度条用的 \r、响铃符）换成空格。工具输出可能来自磁盘上的任意文件。
 */
function safeLines(text: string): string[] {
	return stripTerminalSequences(text)
		.replace(/\t/g, "   ")
		.split(/\r?\n/)
		.map((line) => replaceControlCharacters(line));
}

/**
 * 来自后端的文字（用户消息、回答、标题、模型名、出错原因等）交给组件之前先经过这里：做和 safeLines 相同的处理，
 * 再按换行拼回去，保留换行。这些文字可能夹带网页等外部内容，其中的终端控制序列不能原样写进终端。
 */
export function safeText(text: string): string {
	return safeLines(text).join("\n");
}

/** 输出的最后几行，去掉末尾的空行；没有输出时为空数组。 */
function tailLines(output: string): string[] {
	const lines = safeLines(output);
	while (lines.length > 0 && lines.at(-1)?.trim() === "") lines.pop();
	return lines.slice(-TAIL_LINES);
}

/** 来自后端的一段文字合成一行显示：去掉控制序列，换行换成空格。 */
function oneLine(text: string): string {
	return safeLines(text).join(" ");
}

/**
 * 各工具在调用行上显示哪个参数：按顺序取第一个是文字的（note 显示内容，没有内容时显示编号）；
 * null 表示不显示参数（edit_tga_md 的参数是修改的列表，就算模型多给了 path 也不显示）。没列出的工具（读、写、编辑）显示 path。
 */
const CALL_ARGUMENTS: ReadonlyMap<string, readonly string[] | null> = new Map([
	["bash", ["command"]],
	["web_search", ["query"]],
	["web_fetch", ["url"]],
	["edit_tga_md", null],
	["note", ["content", "id"]],
	["recall", ["query"]],
]);

/**
 * 调用行上显示的参数（见 CALL_ARGUMENTS）；recall 看前后文时没有 query，写"条目 5123 前后"；schedule 见 scheduleArgument()，
 * subagent 见 subagentArgument()（要用结果的 details 补上编号），worker 见 workerArgument()。没有时为 undefined。
 */
function callArgument(name: string, args: CallArgs | undefined, details: unknown): string | undefined {
	if (name.startsWith("mcp__")) return undefined;
	if (name === "schedule") return scheduleArgument(args);
	if (name === "subagent") return subagentArgument(args, details);
	if (name === "worker") return workerArgument(args, details);
	const keys = CALL_ARGUMENTS.get(name);
	if (keys === null) return undefined;
	for (const key of keys ?? ["path"]) {
		const value = args?.[key];
		if (typeof value === "string") return value;
	}
	if (name === "recall" && typeof args?.entryId === "number") return `条目 ${args.entryId} 前后`;
	return undefined;
}

/**
 * schedule 调用行上的参数（阶段文档 B-6 的 6.7）：建时是 cron（段之间一个空格）加内容，调用行只显示到内容的第一行；
 * 列出时是"列出"；取消时是编号。参数认不出时为 undefined。
 */
function scheduleArgument(args: CallArgs | undefined): string | undefined {
	const action = args?.action;
	if (action === "list") return "列出";
	const id = args?.id;
	if (action === "cancel") return typeof id === "string" ? id : undefined;
	const cron = args?.cron;
	if (action !== "create" || typeof cron !== "string") return undefined;
	const pattern = cron.trim().split(/\s+/u).join(" ");
	const content = args?.content;
	return typeof content === "string" ? `${pattern} ${content.trim()}` : pattern;
}

/**
 * 后端写的一份数据（工具结果的 details、回报条目的 data）里的字段：名字按 protocol/details.ts 里的类型 T 查，后端改了
 * 字段名这里编译就报错；值仍然当成不可信的，用之前逐个查类型：tga.db 里存着以前写下的结果，形状可能是旧的。
 */
type Fields<T> = { readonly [K in T extends unknown ? keyof T : never]?: unknown };

/** 把 details 或 data 当成 T 的字段来读；不是对象时为空。 */
function fieldsOf<T>(details: unknown): Fields<T> {
	return (typeof details === "object" && details !== null ? details : {}) as Fields<T>;
}

/** 子 agent 的编号：结果里有就用结果的（a5400），否则用参数里的，只写了数字的补上 a。认不出时为 undefined。 */
function subagentId(args: CallArgs | undefined, details: unknown): string | undefined {
	const fromResult = fieldsOf<SubagentDetails>(details).id;
	if (typeof fromResult === "string") return oneLine(fromResult);
	const given = args?.id;
	if (typeof given !== "string" || given.trim() === "") return undefined;
	const id = oneLine(given.trim());
	return /^\d+$/u.test(id) ? `a${id}` : id;
}

/**
 * subagent 调用行上的参数（阶段文档 B-7 的 6.9）：派是"派 a5400：<任务>"，还在执行、拿不到编号时先写"派：<任务>"；
 * 发是"发给 a5400：<消息>"；停是"停 a5400"。调用行只显示到任务、消息的第一行。参数认不出时为 undefined。
 */
function subagentArgument(args: CallArgs | undefined, details: unknown): string | undefined {
	const action = args?.action;
	const id = subagentId(args, details);
	const text = (key: string) => {
		const value = args?.[key];
		return typeof value === "string" ? value.trim() : "";
	};
	const withText = (head: string, value: string) => (value === "" ? head : `${head}：${value}`);
	if (action === "spawn") {
		return withText(typeof fieldsOf<SubagentDetails>(details).id === "string" ? `派 ${id}` : "派", text("task"));
	}
	if (action === "send") return withText(id === undefined ? "发给" : `发给 ${id}`, text("message"));
	if (action === "stop") return id === undefined ? "停" : `停 ${id}`;
	return undefined;
}

/** worker 的写法：#12《车险》；还没有标题时只写 #12（和后端给 Router 看的一样）。标题来自后端，去掉控制序列、合成一行。 */
function workerName(id: number, title: string): string {
	const shown = oneLine(title);
	return shown === "" ? `#${id}` : `#${id}《${shown}》`;
}

/** 工具 worker 参数里的编号：12、#12、# 12 和数字 12 都写成 #12；认不出时原样合成一行；没给时为 undefined。 */
function workerIdArgument(raw: unknown): string | undefined {
	if (typeof raw === "number") return `#${raw}`;
	if (typeof raw !== "string" || raw.trim() === "") return undefined;
	const match = /^#?\s*(\d+)$/u.exec(raw.trim());
	return match === null ? oneLine(raw.trim()) : `#${match[1]}`;
}

/**
 * worker 调用行上的参数（阶段文档 C-1 的 6.8）：新建是"新建 #14《寿险》"，发是"发给 #12《车险》"，改了标题时是
 * "发给 #12《车险》，改名《成都出差》"，停是"停 #12《车险》"，列出是"列出"。编号和标题取自结果的 details；还在执行、
 * 出错时没有 details，按参数写：新建写参数里的标题，发和停写参数里的编号。动作看参数，找不到参数（回答条目还没加载）
 * 时看 details 里的。认不出时为 undefined。
 */
function workerArgument(args: CallArgs | undefined, details: unknown): string | undefined {
	const fields = fieldsOf<WorkerDetails>(details);
	const { id, title, renamedFrom } = fields;
	const action = args?.action ?? fields.action;
	const done = typeof id === "number" && typeof title === "string";
	if (action === "list") return "列出";
	if (action === "new") {
		if (done) return `新建 ${workerName(id, title)}`;
		const given = typeof args?.title === "string" ? oneLine(args.title.trim()) : "";
		return given === "" ? "新建" : `新建《${given}》`;
	}
	if (action !== "send" && action !== "stop") return undefined;
	const verb = action === "send" ? "发给" : "停";
	if (done && action === "send" && typeof renamedFrom === "string") {
		return `发给 ${workerName(id, renamedFrom)}，改名《${oneLine(title)}》`;
	}
	if (done) return `${verb} ${workerName(id, title)}`;
	const given = workerIdArgument(args?.id);
	return given === undefined ? verb : `${verb} ${given}`;
}

/**
 * worker 新建、发的时候带的备注（6.8），显示在调用行下面：范围、背景各一行，开头和派活消息里的一样；没写的不列，
 * 别的动作没有。内容来自模型，去掉控制序列、合成一行。
 */
function workerNoteLines(args: CallArgs | undefined): string[] {
	if (args?.action !== "new" && args?.action !== "send") return [];
	const lines: string[] = [];
	for (const [key, label] of [
		["scope", SCOPE_LABEL],
		["background", BACKGROUND_LABEL],
	] as const) {
		const value = args[key];
		if (typeof value === "string" && value.trim() !== "") lines.push(`${label}${oneLine(value.trim())}`);
	}
	return lines;
}

/** bash 是不是在后台跑：参数里设了 run_in_background，或者结果的 details 写着 background（超时超过 600 秒转到后台的）。 */
function inBackground(name: string, args: CallArgs | undefined, details: unknown): boolean {
	return (
		name === "bash" &&
		(args?.run_in_background === true || fieldsOf<BackgroundBashDetails>(details).background === true)
	);
}

/**
 * 调用行：▸ 工具名  参数。参数见 callArgument()：bash 的命令、web_search 的查询、web_fetch 的网址、note 的内容、
 * recall 的关键词、schedule 的 cron 和内容、subagent 的动作和编号、worker 的动作和哪个 worker，其他工具的 path；
 * 只取第一行，后面还有时加"…"。
 * 没有参数或不显示参数时只写工具名。bash 在后台跑时工具名后面标"后台"（B-7 的 6.9）。details 是结果的，还在执行时没有。
 */
function callLine(name: string, args: CallArgs | undefined, details?: unknown): string {
	const tool = `${oneLine(name)}${inBackground(name, args, details) ? " 后台" : ""}`;
	const value = callArgument(name, args, details);
	if (value === undefined) return `▸ ${tool}`;
	const [first = "", ...rest] = safeLines(value.trim());
	return `▸ ${tool}  ${first}${rest.length > 0 ? "…" : ""}`;
}

/**
 * 一条用户消息下面附上的笔记（阶段文档 B-5 的 6.7）：灰色的"附上了 N 条记忆"，下面每条一行"编号 内容"，
 * 缩进两格、和消息的文字对齐，每行按宽度截断。编号和内容来自笔记文件，去掉控制序列，换行换成空格。
 */
export function attachedNotesView(notes: readonly { readonly id: string; readonly content: string }[]): Component {
	return new ToolCallView([
		resultLine(gray(`附上了 ${notes.length} 条记忆`)),
		...notes.map((note) => resultLine(gray(`${oneLine(note.id)} ${oneLine(note.content)}`))),
	]);
}

/** 结果的一行：缩进两格。 */
function resultLine(text: string): string {
	return `  ${text}`;
}

/** 一次工具调用显示成的组件：调用行，下面是结果。每行超过宽度时截断，不折行。 */
class ToolCallView implements Component {
	readonly #lines: readonly string[];

	constructor(lines: readonly string[]) {
		this.#lines = lines;
	}

	/** 每一行按宽度截断，超出的部分换成"…"。 */
	render(width: number): string[] {
		return this.#lines.map((line) => truncateToWidth(line, Math.max(1, width), "…"));
	}

	/** 没有按宽度缓存的内容，不用做什么。 */
	invalidate(): void {}
}

/** 工具结果的消息里要用的部分。details 是工具给界面的数据，网页工具和 edit_tga_md 的结果行从这里取。 */
type ResultMessage = {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly content: readonly { readonly type: string; readonly text?: string }[];
	readonly details?: unknown;
	readonly isError: boolean;
};

/** edit_tga_md 的结果最多列出这么多行删掉和加上的行，多了另起一行写总数。 */
const TGA_MD_CHANGE_LINES = 10;

/**
 * edit_tga_md 成功时的结果行（阶段文档 A-6 的第 7 节），取自 details 里的 removed 和 added：先列删掉的行（"- 原文"），
 * 再列加上的行（"+ 原文"），最多 TGA_MD_CHANGE_LINES 行，多了再加一行"……共 N 行"。两种行都没有时为空数组。
 * 行的内容来自 TGA.md，和其他来自后端的文字一样去掉控制序列。
 */
function tgaMdChangeLines(fields: Fields<TgaMdDetails>): string[] {
	const texts = (value: unknown) =>
		Array.isArray(value) ? value.filter((line): line is string => typeof line === "string") : [];
	const changes = [
		...texts(fields.removed).map((line) => `- ${oneLine(line)}`),
		...texts(fields.added).map((line) => `+ ${oneLine(line)}`),
	];
	if (changes.length <= TGA_MD_CHANGE_LINES) return changes;
	return [...changes.slice(0, TGA_MD_CHANGE_LINES), `……共 ${changes.length} 行`];
}

/** 笔记的范围在结果行上的说法：全局；这个对话的写"本对话"，别的对话写"对话 12"。认不出时为 undefined。 */
function noteScope(scope: unknown, conversationId: number): string | undefined {
	if (scope === "global") return "全局";
	if (typeof scope !== "number") return undefined;
	return scope === conversationId ? "本对话" : `对话 ${scope}`;
}

/**
 * note 成功时的结果行（阶段文档 B-5 的 6.7），取自 details：记一条是"记下了 n5130（全局）"或"已有相同的 n5130，没有再记"，
 * 改一条是"改了 n5130（全局）"或"n5130 没有变化"，删一条是"删了 n5130（对话 12）"。拿不到要用的字段时为 undefined。
 */
function noteLine(fields: Fields<NoteDetails>, conversationId: number): string | undefined {
	const { action, id } = fields;
	const scope = noteScope(fields.scope, conversationId);
	if (typeof id !== "string" || scope === undefined) return undefined;
	const note = oneLine(id);
	if (action === "add")
		return fields.duplicate === true ? `已有相同的 ${note}，没有再记` : `记下了 ${note}（${scope}）`;
	if (action === "edit") return fields.unchanged === true ? `${note} 没有变化` : `改了 ${note}（${scope}）`;
	if (action === "delete") return `删了 ${note}（${scope}）`;
	return undefined;
}

/**
 * recall 成功时的结果行（6.7），取自 details：搜笔记、搜对话写找到几条；看前后文写看的是哪个对话的哪一段，
 * 这个对话的写"本对话"。拿不到要用的字段时为 undefined。
 */
function recallLine(fields: Fields<RecallDetails>, conversationId: number): string | undefined {
	const { action, count, from, to } = fields;
	if (action === "search_notes" && typeof count === "number") {
		return count === 0 ? "没有找到笔记" : `找到 ${count} 条笔记`;
	}
	if (action === "search_history" && typeof count === "number") {
		return count === 0 ? "没有找到消息" : `找到 ${count} 条消息`;
	}
	if (action === "read_history" && typeof fields.conversationId === "number") {
		if (typeof from !== "number" || typeof to !== "number") return undefined;
		const where = fields.conversationId === conversationId ? "本对话" : `对话 ${fields.conversationId} `;
		return `${where}的条目 ${from} 到 ${to}`;
	}
	return undefined;
}

/** 这台电脑的系统时区，schedule 的结果行和 /tasks 按它写时间。 */
const LOCAL_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * 按这台电脑的时区写到分钟、带星期、不带年份的时间，比如"12-12 周六 09:00"。服务器的时区设成开发者所在的时区
 * （DECISIONS 2026-12-09"上云（B-1）"），和模型回复里按后端时区写的一致。schedule 的结果行和 /tasks 共用。
 */
export function localTimeText(timestamp: number): string {
	const { date, weekday, time } = timeParts(timestamp, LOCAL_TIME_ZONE);
	return `${date.slice("YYYY-".length)} ${weekday} ${time}`;
}

/**
 * schedule 成功时的结果行（阶段文档 B-6 的 6.7），取自 details：建是"设好了 s5200，下次 12-12 周六 09:00"，列出是"3 个定时任务"
 * 或"没有定时任务"，取消是"取消了 s5200"。下次的时间按这台电脑的时区写（localTimeText()）。拿不到要用的字段时为 undefined。
 */
function scheduleLine(fields: Fields<ScheduleDetails>): string | undefined {
	const { action, id, next, count } = fields;
	if (action === "create" && typeof id === "string" && typeof next === "number") {
		return `设好了 ${oneLine(id)}，下次 ${localTimeText(next)}`;
	}
	if (action === "list" && typeof count === "number") return count === 0 ? "没有定时任务" : `${count} 个定时任务`;
	if (action === "cancel" && typeof id === "string") return `取消了 ${oneLine(id)}`;
	return undefined;
}

/**
 * subagent 成功时的结果行（阶段文档 B-7 的 6.9），取自 details：派是"派出了 a5400"，发是"发给了 a5400"，停是"停了 a5400"，
 * 它本来就没在做事时是"a5400 现在没在做事"。拿不到要用的字段时为 undefined。
 */
function subagentLine(fields: Fields<SubagentDetails>): string | undefined {
	const { action, id } = fields;
	if (typeof id !== "string") return undefined;
	const label = oneLine(id);
	if (action === "spawn") return `派出了 ${label}`;
	if (action === "send") return `发给了 ${label}`;
	if (action === "stop") return fields.stopped === false ? `${label} 现在没在做事` : `停了 ${label}`;
	return undefined;
}

/**
 * 读、写、编辑、网页工具、edit_tga_md、note、recall、schedule 和 subagent 成功时的结果行（阶段文档 A-5 的 7.2、A-6 的第 7 节、
 * B-5 的 6.7、B-6 的 6.7、B-7 的 6.9），除了读、写、编辑，内容都取自 details：web_search 写结果条数；web_fetch 写标题，
 * 没有标题时写网址，经 Jina 时注明，截断时第二行写全文文件，没存成时写"全文没能保存"；edit_tga_md 见 tgaMdChangeLines()；
 * note 见 noteLine()，recall 见 recallLine()，schedule 见 scheduleLine()，subagent 见 subagentLine()。拿不到要用的字段
 * （edit_tga_md 是两种行都没有）时，和读、写、编辑一样写"完成"。
 * 标题来自网页，和其他来自后端的文字一样去掉控制序列。结果开头的外部内容提示在 output 里，不显示。
 * conversationId 是这条结果所在的对话，note 的范围、recall 看前后文的对话按它说"本对话"。
 */
function doneLines(name: string, details: unknown, conversationId: number): string[] {
	if (name === "edit_tga_md") {
		const changes = tgaMdChangeLines(fieldsOf<TgaMdDetails>(details));
		if (changes.length > 0) return changes;
	}
	const line =
		name === "note"
			? noteLine(fieldsOf<NoteDetails>(details), conversationId)
			: name === "recall"
				? recallLine(fieldsOf<RecallDetails>(details), conversationId)
				: name === "schedule"
					? scheduleLine(fieldsOf<ScheduleDetails>(details))
					: name === "subagent"
						? subagentLine(fieldsOf<SubagentDetails>(details))
						: undefined;
	if (line !== undefined) return [line];
	const { results } = fieldsOf<WebSearchDetails>(details);
	if (name === "web_search" && typeof results === "number") return [`${results} 条结果`];
	const page = fieldsOf<WebFetchDetails>(details);
	const heading = typeof page.title === "string" ? page.title : page.url;
	if (name === "web_fetch" && typeof heading === "string") {
		const first = `${oneLine(heading)}${page.via === "jina" ? "（经 Jina）" : ""}`;
		if (page.truncated !== true) return [first];
		return [first, typeof page.file === "string" ? `全文在 ${oneLine(page.file)}` : "全文没能保存"];
	}
	return ["完成"];
}

/**
 * 已完成的调用（pi.tool-result 条目）：调用行，下面是结果。bash 显示输出的最后几行，没有输出时写"（没有输出）"；
 * 在后台跑的 bash 成功时只写"后台命令 b5300 开始跑了"（B-7 的 6.9），它的输出在日志里，跑完另有一条消息；
 * MCP 服务返回的结果显示一行预览。worker 的结果写在调用行上，下面只列备注（workerNoteLines()，出错时也列）。
 * 其他工具成功时按 doneLines()。出错时再加一行红色的原因：第一条 error 级别的诊断，没有时取输出的最后一行。
 * 有诊断时，内容的最后一项是给模型看的 <harness> 诊断块，不显示。
 */
function toolResultView(entry: EntryRecord, message: ResultMessage, argsOf: ArgsLookup): Component {
	const diagnostics = (entry.data as { diagnostics?: readonly ToolDiagnostic[] } | undefined)?.diagnostics ?? [];
	const content = diagnostics.length > 0 ? message.content.slice(0, -1) : message.content;
	const output = tailLines(content.flatMap((item) => (item.type === "text" ? [item.text ?? ""] : [])).join("\n"));
	const args = argsOf(message.toolCallId);
	const lines = [callLine(message.toolName, args, message.details)];
	if (message.toolName === "worker") lines.push(...workerNoteLines(args).map((line) => resultLine(gray(line))));
	const backgroundId = fieldsOf<BackgroundBashDetails>(message.details).id;
	if (message.toolName === "bash" && !message.isError && inBackground("bash", undefined, message.details)) {
		lines.push(
			resultLine(gray(typeof backgroundId === "string" ? `后台命令 ${oneLine(backgroundId)} 开始跑了` : "完成")),
		);
	} else if (message.toolName === "bash") {
		lines.push(...(output.length > 0 ? output : ["（没有输出）"]).map((line) => resultLine(gray(line))));
	}
	// MCP 的预览取自服务返回的内容，不把给模型的外部内容提示当成结果或报错显示。
	const preview = fieldsOf<McpDetails>(message.details).mcpPreview;
	if (message.toolName.startsWith("mcp__") && typeof preview === "string") {
		const summary = oneLine(preview);
		lines.push(resultLine(message.isError ? red(`出错：${summary}`) : gray(summary)));
	} else if (message.isError) {
		const reason = diagnostics.find((diagnostic) => diagnostic.severity === "error")?.message;
		const text = reason === undefined ? output.at(-1) : safeLines(reason.trim())[0];
		lines.push(resultLine(red(`出错：${text ?? "原因不明"}`)));
	} else if (message.toolName !== "bash" && message.toolName !== "worker") {
		lines.push(
			...doneLines(message.toolName, message.details, entry.conversationId).map((line) => resultLine(gray(line))),
		);
	}
	return new ToolCallView(lines);
}

/**
 * 正在运行的调用：pi.live 里这一轮还没完成的调用，按调用顺序各占一段，段与段之间空一行。每段是调用行，下面一行：
 * 还没开始时灰色"等待中"；运行中的 bash 显示已有输出的最后几行，没有输出时（以及其他工具）显示灰色"运行中"。
 * 完成的调用不在这里，它们以结果条目的形式出现在对话内容里。
 */
export class LiveToolsView extends Container {
	/** 换成 state 里正在运行的调用。 */
	update(state: ConnectionState, argsOf: ArgsLookup): void {
		this.clear();
		for (const slot of docOf<LiveState>(state, "pi.live")?.tools ?? []) {
			if (slot.status === "done") continue;
			const output = slot.name === "bash" ? tailLines(slot.output ?? "") : [];
			const result = slot.status === "pending" ? ["等待中"] : output.length > 0 ? output : ["运行中"];
			const lines = [callLine(slot.name, argsOf(slot.callId)), ...result.map((line) => resultLine(gray(line)))];
			if (this.children.length > 0) this.addChild(new Spacer(1));
			this.addChild(new ToolCallView(lines));
		}
	}
}

/** 一行灰色的提示。文字可能来自后端（条目的种类名、回答的出错原因），先去掉控制序列。 */
function note(text: string): Component {
	return new Text(gray(safeText(text)), 0, 0);
}

/** 用户输入：文字，或者文字和图片的列表。正式条目里的和收件箱里排队的都是这个形状。 */
type InputContent = string | readonly { readonly type: string; readonly text?: string }[];

/** 用户输入的文字；图片显示成"[图片]"。 */
function inputText(content: InputContent): string {
	if (typeof content === "string") return content;
	return content.map((block) => (block.type === "text" ? (block.text ?? "") : "[图片]")).join("");
}

/** 用户的消息：第一行前面是彩色的"›"，换行和折行后的内容对齐缩进。去掉控制序列后原样显示，不按 Markdown 渲染。 */
class UserText implements Component {
	readonly #text: string;
	#cache: { width: number; lines: string[] } | undefined;

	constructor(text: string) {
		this.#text = safeText(text);
	}

	render(width: number): string[] {
		if (this.#cache?.width !== width) {
			// 太窄放不下前缀时只显示文字，保证每行不超过宽度。
			const lines =
				width < 3
					? wrapTextWithAnsi(this.#text, Math.max(1, width))
					: wrapTextWithAnsi(this.#text, width - 2).map((line, i) => `${i === 0 ? accent("›") : " "} ${line}`);
			this.#cache = { width, lines };
		}
		return this.#cache.lines;
	}

	invalidate(): void {
		this.#cache = undefined;
	}
}

/**
 * Router 对话里的回报条目显示成的组件（阶段文档 C-1 的 6.8），data 是后端写的（server/router/report.ts），
 * 种类名和 data 的形状在 protocol/details.ts：
 * - tga.worker-input（开发者直接在 worker 里说的话）：和用户消息一样显示原话，下面一行"▸ worker  发给 #12《车险》"；
 * - tga.worker-answer：第一行带颜色"#12 车险 · 09:52"，有起因时接在后面（reportCause()），下面缩进两格，
 *   按回答的方式用 Markdown 渲染存下的回答文字；
 * - tga.worker-failed：一行红色"#13 成都出差 · 09:58 · 没答成：模型请求出错"。
 * 时间是条目里给 Router 的那条消息的时间，按这台电脑的时区写到分钟。来自后端的文字都去掉控制序列。
 * data 认不出时，和其他种类一样只显示种类名。
 */
function reportView(entry: EntryRecord): Component {
	const fields = fieldsOf<WorkerInputData | WorkerAnswerData | WorkerFailedData>(entry.data);
	const { worker, title } = fields;
	if (typeof worker !== "number" || typeof title !== "string") return note(entry.kind);
	if (entry.kind === WORKER_INPUT_ENTRY) {
		const view = new Container();
		view.addChild(new UserText(typeof fields.text === "string" ? fields.text : ""));
		view.addChild(new ToolCallView([`▸ worker  发给 ${workerName(worker, title)}`]));
		return view;
	}
	const name = oneLine(title) === "" ? `#${worker}` : `#${worker} ${oneLine(title)}`;
	const timestamp = entry.model?.[0]?.timestamp;
	const head = typeof timestamp === "number" ? [name, timeParts(timestamp, LOCAL_TIME_ZONE).time] : [name];
	if (entry.kind === WORKER_FAILED_ENTRY) {
		const reason = typeof fields.reason === "string" ? oneLine(fields.reason) : "原因不明";
		return new Text(red([...head, `没答成：${reason}`].join(" · ")), 0, 0);
	}
	const cause = reportCause(fields.cause, fields.causeId);
	const view = new Container();
	view.addChild(new Text(accent([...head, ...(cause === undefined ? [] : [cause])].join(" · ")), 0, 0));
	const text = typeof fields.text === "string" ? safeText(fields.text).trim() : "";
	if (text !== "") view.addChild(new Markdown(text, 2, 0, MARKDOWN_THEME));
	return view;
}

/**
 * worker 回答的起因（6.8）："定时任务 s5200""后台命令 b5300 跑完""子 agent a5400 回来了"，编号是 data 里的 causeId，
 * 没有时不写编号。Router 派的、开发者直接说的不写，为 undefined。
 */
function reportCause(cause: unknown, causeId: unknown): string | undefined {
	const id = typeof causeId === "string" ? ` ${oneLine(causeId)}` : "";
	if (cause === "schedule") return `定时任务${id}`;
	if (cause === "background") return `后台命令${id} 跑完`;
	if (cause === "subagent") return `子 agent${id} 回来了`;
	return undefined;
}

/** 回答里要显示的部分。正式条目里的回答和 pi.live 里正在生成的回答都是这个形状。 */
type AnswerMessage = {
	readonly content: readonly { readonly type: string; readonly text?: string; readonly thinking?: string }[];
	readonly stopReason?: string;
	readonly errorMessage?: string;
};

/**
 * 一条回答：思考内容用灰色斜体放在上面，正文按 Markdown 渲染；没有正常结束时，末尾加一句灰色说明。
 * 可以反复 update：正在生成的回答每次更新都复用已有的 Markdown 组件，只换文字。
 */
export class AnswerView extends Container {
	#parts: { kind: "text" | "thinking"; markdown: Markdown }[] = [];

	/** 换成 message 的内容；undefined 表示没有回答，什么也不显示。 */
	update(message: AnswerMessage | undefined): void {
		const previous = this.#parts;
		this.#parts = [];
		this.clear();
		for (const block of message?.content ?? []) {
			const kind = block.type === "thinking" || block.type === "text" ? block.type : undefined;
			// 先去掉控制序列再去首尾空白：只有控制序列的一段会变成空的，不显示。
			const text = safeText((kind === "thinking" ? block.thinking : block.text) ?? "").trim();
			if (kind === undefined || text === "") continue;
			const reused = previous[this.#parts.length];
			const markdown = reused?.kind === kind ? reused.markdown : newMarkdown(kind);
			markdown.setText(text);
			// 思考内容和正文、几段正文之间空一行。
			if (this.#parts.length > 0) this.addChild(new Spacer(1));
			this.#parts.push({ kind, markdown });
			this.addChild(markdown);
		}
		const ending = message === undefined ? undefined : endingNote(message);
		if (ending !== undefined) this.addChild(note(ending));
	}
}

/** 新建一段正文或思考内容的 Markdown 组件。 */
function newMarkdown(kind: "text" | "thinking"): Markdown {
	return kind === "thinking"
		? new Markdown("", 0, 0, MARKDOWN_THEME, { color: gray, italic: true })
		: new Markdown("", 0, 0, MARKDOWN_THEME);
}

/** 回答没有正常结束时末尾的说明。 */
function endingNote(message: AnswerMessage): string | undefined {
	switch (message.stopReason) {
		case "aborted":
			return "（已中断）";
		case "error":
			return `出错：${message.errorMessage ?? "原因不明"}`;
		case "length":
			return "（回答达到长度上限，被截断了）";
		default:
			return undefined;
	}
}

/** 视图里的一个内置文档，比如 pi.live；还没有视图或没有这个文档时为 undefined。 */
function docOf<T>(state: ConnectionState, kind: string): T | undefined {
	return state.view?.docs[kind] as T | undefined;
}

/** pi.live 里正在生成的回答；没有时为 undefined。 */
export function liveAnswer(state: ConnectionState): AnswerMessage | undefined {
	return docOf<LiveState>(state, "pi.live")?.generation?.message;
}

/** 收件箱里排队等回答的用户消息。直接写入条目的提交（mode 为 write）不是用户消息，不算在内。 */
function queuedInputs(state: ConnectionState): InputContent[] {
	const items = docOf<InboxState>(state, "pi.inbox")?.items ?? [];
	return items.flatMap((item) => (item.mode === "write" ? [] : [item.content]));
}

/** 排队区每条消息最多显示几行（按终端宽度折行以后算），多出来的写成一行"……还有 N 行"。 */
const QUEUE_LINES = 3;

/** 排队区的一条消息：标签（"排队中"或"等待发送"）和原文。 */
type QueuedMessage = { readonly label: string; readonly text: string };

/**
 * 排队中（pi.inbox）和待发列表里的消息，灰色，按先后顺序各占一段。每条按宽度折行以后最多显示 QUEUE_LINES 行，
 * 多出来的写成一行"……还有 N 行"：回答进行中粘贴一段很长的日志时，排队区不会高过一屏、把正在生成的回答挤到可见区域上方，
 * 不然 pi-tui 每次流式更新都要清屏、整个重画。按行数算的是屏幕上显示的行，一整段不换行的长文字折行后同样会很高。
 * 折行的结果按宽度缓存：流式更新时排队的消息一般不变，不用每次重新折行。
 */
export class QueueView implements Component {
	#messages: readonly QueuedMessage[] = [];
	#cache: { width: number; lines: string[] } | undefined;

	/** 换成 state 里排队和待发的消息。和上次一样时（流式更新时一般都一样）什么都不做。 */
	update(state: ConnectionState): void {
		const messages = [
			...queuedInputs(state).map((content) => ({ label: "排队中", text: inputText(content) })),
			...state.pending.map((message) => ({ label: "等待发送", text: message.text })),
		];
		const same =
			messages.length === this.#messages.length &&
			messages.every(
				(message, i) => message.label === this.#messages[i]?.label && message.text === this.#messages[i]?.text,
			);
		if (same) return;
		this.#messages = messages;
		this.#cache = undefined;
	}

	/** 各条消息折行、折叠以后的行，灰色；文字来自后端，先去掉控制序列。没有消息时为空数组。 */
	render(width: number): string[] {
		if (this.#cache?.width !== width) {
			const lines = this.#messages.flatMap(({ label, text }) =>
				fold(wrapTextWithAnsi(safeText(`${label}：${text}`), Math.max(1, width))),
			);
			this.#cache = { width, lines: lines.map(gray) };
		}
		return this.#cache.lines;
	}

	/** 主题变了：下次渲染时重新折行。 */
	invalidate(): void {
		this.#cache = undefined;
	}
}

/** 一条消息折行以后的行：不超过 QUEUE_LINES 行时原样返回，否则只留前 QUEUE_LINES 行，再加一行"……还有 N 行"。 */
function fold(lines: string[]): string[] {
	if (lines.length <= QUEUE_LINES) return lines;
	return [...lines.slice(0, QUEUE_LINES), `……还有 ${lines.length - QUEUE_LINES} 行`];
}

const STATUS_TEXT: Readonly<Record<ConnectionStatus, string>> = {
	connecting: "连接中",
	connected: "已连接",
	reconnecting: "重连中",
	rejected: "连接被拒绝",
};

/**
 * 状态栏：连接状态、当前对话编号、忙闲、排队数、当前模型、当前对话的用量；有失败原因时另起一行用红色显示。
 * 有界面自己的提示（hint）时，那一行显示提示。
 */
export function statusText(state: ConnectionState, hint?: Hint): string {
	const parts = [STATUS_TEXT[state.status], `#${state.conversationId}`];
	if (state.view !== undefined) {
		parts.push(docOf<LiveState>(state, "pi.live")?.run === undefined ? "空闲" : "回答中");
		const queued = queuedInputs(state).length;
		if (queued > 0) parts.push(`排队 ${queued}`);
		const model = currentModel(state);
		if (model !== undefined) parts.push(modelName(model));
		parts.push(...usageParts(currentUsage(state)));
	}
	const status = gray(parts.join(" · "));
	// 提示和失败原因里可能有后端给的文字（厂商名、models.json 的问题、出错说明），先去掉控制序列。
	if (hint !== undefined) {
		const text = safeText(hint.text);
		return `${status}\n${hint.tone === "notice" ? gray(text) : red(text)}`;
	}
	const failure = failureText(state);
	return failure === undefined ? status : `${status}\n${red(safeText(failure))}`;
}

/**
 * 界面自己的提示，显示在状态栏失败原因的那一行，盖住失败原因。
 * error 用红色（命令的用法、models.json 的问题等），notice 用灰色（比如添加厂商成功）。
 */
export type Hint = { readonly text: string; readonly tone: "error" | "notice" };

/**
 * 对话列表里的一行：左边是编号和标题，标题为空时写"（还没有消息）"；
 * 右边是灰色的说明，依次是"当前""回答中"和最近活动时间，没有的项不写。value 是对话编号。
 */
export function conversationItem(summary: ConversationSummary, currentId: number, now: number): SelectItem {
	const title = summary.title === "" ? "（还没有消息）" : safeText(summary.title);
	const notes = [
		...(summary.conversationId === currentId ? ["当前"] : []),
		...(summary.busy ? ["回答中"] : []),
		...(summary.lastActivity === undefined ? [] : [ago(summary.lastActivity, now)]),
	];
	const item: SelectItem = { value: String(summary.conversationId), label: `#${summary.conversationId}  ${title}` };
	if (notes.length > 0) item.description = notes.join(" · ");
	return item;
}

/** 多久之前："刚刚""5 分钟前""3 小时前""2 天前"；超过 30 天写日期（本地时间，如 2026-11-02）。时间在将来时也算"刚刚"。 */
export function ago(timestamp: number, now: number): string {
	const minutes = Math.floor((now - timestamp) / 60_000);
	if (minutes < 1) return "刚刚";
	if (minutes < 60) return `${minutes} 分钟前`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours} 小时前`;
	const days = Math.floor(hours / 24);
	if (days <= 30) return `${days} 天前`;
	const date = new Date(timestamp);
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 当前对话的模型（pi.agent 里记的）；还没有视图或没有记模型时为 undefined。 */
export function currentModel(state: ConnectionState): ModelRef | undefined {
	return docOf<AgentState>(state, "pi.agent")?.model;
}

/** 两个模型是不是同一个；有一个是 undefined 时不是。 */
export function sameModel(a: ModelRef | undefined, b: ModelRef | undefined): boolean {
	return a !== undefined && b !== undefined && a.provider === b.provider && a.modelId === b.modelId;
}

/** 模型写成"厂商/模型"，和 /model 命令的参数一样。名字来自后端，状态栏和模型列表都经过这里，先去掉控制序列。 */
export function modelName(model: ModelRef): string {
	return safeText(`${model.provider}/${model.modelId}`);
}

/**
 * 模型列表里的一行：左边是"厂商/模型"，是当前模型时右边用灰色标"当前"。
 * value 是这个模型在列表里的序号，不用名字：手工写的厂商名里可能有 /，名字拆不回厂商和模型。
 */
export function modelItem(model: ModelRef, index: number, current: ModelRef | undefined): SelectItem {
	const item: SelectItem = { value: String(index), label: modelName(model) };
	if (sameModel(model, current)) item.description = "当前";
	return item;
}

/** models.json 有问题时的提示：第一行说明仍在用上次读成功的配置，下面每个问题一行。 */
export function problemsText(problems: readonly string[]): string {
	return ["models.json 有问题，仍在用上次读成功的配置：", ...problems.map((problem) => `  ${problem}`)].join("\n");
}

/** run 没有得到回答的原因。 */
const RUN_FAILURE_TEXT: Readonly<Record<RunFailure["reason"], string>> = {
	model_error: "模型出错",
	no_model: "没有可用的模型",
	aborted: "已中止",
	reset: "上下文已重置",
	faulted: "后端内部错误",
	orphaned: "任务无法继续",
	interrupted: "回答多次被打断",
	restart_limit: "回答反复中断，已放弃",
	nothing_to_answer: "没有需要回答的内容",
	turn_limit: "工具调用的轮数达到上限",
};

/**
 * 最近的失败原因，依次取：连接层的失败（令牌被拒、发送失败等）、没连上时连不上的原因、模型请求失败后正在等待重试、
 * 上一次 run 没有得到回答。用户自己中止的不算失败。都没有时为 undefined。
 */
function failureText(state: ConnectionState): string | undefined {
	if (state.error !== undefined) return state.error;
	// 没连上时，视图里的模型重试和回答失败都是断线前的，先说为什么连不上。
	if (state.status !== "connected" && state.connectFailure !== undefined) return state.connectFailure;
	const live = docOf<LiveState>(state, "pi.live");
	const retry = live?.generation?.retry;
	if (retry !== undefined) return `模型请求失败，稍后重试：${retry.error}`;
	const failure = live?.runFailure;
	if (failure === undefined || failure.reason === "aborted") return undefined;
	const reason = RUN_FAILURE_TEXT[failure.reason];
	const text = failure.detail === undefined ? reason : `${reason}：${failure.detail}`;
	return `${text}${stuckText(state, live)}`;
}

/**
 * 回答出错结束、后面还排着用户消息时，接在出错原因后面的提示（阶段文档 B-8 的 6.5，全仓审阅第 16 项）：
 * pi-durable 默认把它们留在收件箱（afterFailedRun 是 keep），不会自己往下走。只算用户消息，和排队数一样。
 * 新的一轮开始时 runFailure 就被清掉了；对话还在回答时也不接，多一层保险。
 */
function stuckText(state: ConnectionState, live: LiveState | undefined): string {
	const queued = queuedInputs(state).length;
	if (queued === 0 || live?.run !== undefined) return "";
	return `；还有 ${queued} 条排着的消息没回答，发一条新消息会接着回答它们，按 Esc 撤回`;
}

/** 用量账本里的一项：pi-ai 的 Usage（累计的 token 数和费用）。 */
export type UsageCounts = UsageState["models"][string];

/** 当前对话的用量账本（pi.usage）；还没有视图时为 undefined。 */
export function currentUsage(state: ConnectionState): UsageState | undefined {
	return docOf<UsageState>(state, "pi.usage");
}

/** 一项用量的 token 数：输入、输出、缓存读、缓存写四项之和，和 pi 命令行客户端的底栏一样，不用厂商报的总数。 */
export function tokensOf(usage: UsageCounts): number {
	return usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

/** 一本用量账本里所有项（各个模型和工具）加起来的 token 数和费用；没有账本时都是 0。 */
export function usageTotal(usage: UsageState | undefined): { tokens: number; cost: number } {
	let tokens = 0;
	let cost = 0;
	for (const bucket of [usage?.models ?? {}, usage?.tools ?? {}]) {
		for (const item of Object.values(bucket)) {
			tokens += tokensOf(item);
			cost += item.cost.total;
		}
	}
	return { tokens, cost };
}

/**
 * token 数的写法，照 pi 命令行客户端的 formatTokens()：不到 1000 写原数，不到 1 万写一位小数的 k（1.2k），
 * 不到 100 万写整数的 k（123k），不到 1000 万写一位小数的 M（1.2M），再往上写整数的 M。
 * 四舍五入会进到下一档的（9,960 写成 10.0k、999,600 写成 1000k）直接用下一档。
 */
export function tokenText(count: number): string {
	if (count < 1000) return String(count);
	if (count < 9950) return `${(count / 1000).toFixed(1)}k`;
	if (count < 999_500) return `${Math.round(count / 1000)}k`;
	if (count < 9_950_000) return `${(count / 1_000_000).toFixed(1)}M`;
	return `${Math.round(count / 1_000_000)}M`;
}

/** 估算的费用："约 $0.137"。写三位小数，和 pi 的底栏一样：DeepSeek 很便宜，两位小数常常只剩 0.00。 */
export function costText(cost: number): string {
	return `约 $${cost.toFixed(3)}`;
}

/**
 * 状态栏里当前对话的用量（阶段文档 B-8 的 6.1）：token 数和估算的费用，各占一段。
 * 费用为 0（价格表里没有价格的模型）时只写 token 数；还没有用量（新对话）时什么都不写。
 */
function usageParts(usage: UsageState | undefined): string[] {
	const { tokens, cost } = usageTotal(usage);
	if (tokens === 0 && cost === 0) return [];
	const parts = [`${tokenText(tokens)} token`];
	if (cost > 0) parts.push(costText(cost));
	return parts;
}
