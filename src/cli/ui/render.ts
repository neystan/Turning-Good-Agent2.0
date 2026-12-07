// CLI 界面的显示规则：对话条目、正在生成的回答、排队和待发的消息、状态栏、对话列表和模型列表各显示成什么样。
// 这里只把数据变成 pi-tui 的组件或文字，不碰终端。颜色只用终端调色板里的 16 色，跟着终端的深色或浅色主题走。
import type { AgentState, EntryRecord, InboxState, LiveState, RunFailure } from "@earendil-works/pi-durable";
import {
	type Component,
	Container,
	type EditorTheme,
	indexedColor,
	Markdown,
	type MarkdownTheme,
	type SelectItem,
	Spacer,
	styleText,
	Text,
	type TextStyle,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { ConversationSummary, ModelRef } from "../../protocol/messages.ts";
import type { ConnectionState, ConnectionStatus, PendingMessage } from "../connection.ts";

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

/** 一个条目显示成的组件。 */
export function entryView(entry: EntryRecord): Component {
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
		default:
			// 工具结果（pi.tool-result）等其他种类，只显示种类名。
			return note(entry.kind);
	}
}

/** 一行灰色的提示。 */
function note(text: string): Component {
	return new Text(gray(text), 0, 0);
}

/** 用户输入：文字，或者文字和图片的列表。正式条目里的和收件箱里排队的都是这个形状。 */
type InputContent = string | readonly { readonly type: string; readonly text?: string }[];

/** 用户输入的文字；图片显示成"[图片]"。 */
function inputText(content: InputContent): string {
	if (typeof content === "string") return content;
	return content.map((block) => (block.type === "text" ? (block.text ?? "") : "[图片]")).join("");
}

/** 用户的消息：第一行前面是彩色的"›"，换行和折行后的内容对齐缩进。原样显示，不按 Markdown 渲染。 */
class UserText implements Component {
	readonly #text: string;
	#cache: { width: number; lines: string[] } | undefined;

	constructor(text: string) {
		this.#text = text.replace(/\t/g, "   ");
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
			const text = (kind === "thinking" ? block.thinking : block.text)?.trim() ?? "";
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

/** 排队中（pi.inbox）和待发列表里的消息，灰色，按先后顺序各占一段；都没有时为空字符串。 */
export function queueText(state: ConnectionState): string {
	const lines = [
		...queuedInputs(state).map((content) => `排队中：${inputText(content)}`),
		...state.pending.map((message: PendingMessage) => `等待发送：${message.text}`),
	];
	return lines.map((line) => gray(line)).join("\n");
}

const STATUS_TEXT: Readonly<Record<ConnectionStatus, string>> = {
	connecting: "连接中",
	connected: "已连接",
	reconnecting: "重连中",
	rejected: "连接被拒绝",
};

/**
 * 状态栏：连接状态、当前对话编号、忙闲、排队数、当前模型；有失败原因时另起一行用红色显示。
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
	}
	const status = gray(parts.join(" · "));
	if (hint !== undefined) return `${status}\n${hint.tone === "notice" ? gray(hint.text) : red(hint.text)}`;
	const failure = failureText(state);
	return failure === undefined ? status : `${status}\n${red(failure)}`;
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
	const title = summary.title === "" ? "（还没有消息）" : summary.title;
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

/** 模型写成"厂商/模型"，和 /model 命令的参数一样。 */
function modelName(model: ModelRef): string {
	return `${model.provider}/${model.modelId}`;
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
 * 最近的失败原因，依次取：连接层的失败（令牌被拒、发送失败等）、模型请求失败后正在等待重试、上一次 run 没有得到回答。
 * 用户自己中止的不算失败。都没有时为 undefined。
 */
function failureText(state: ConnectionState): string | undefined {
	if (state.error !== undefined) return state.error;
	const live = docOf<LiveState>(state, "pi.live");
	const retry = live?.generation?.retry;
	if (retry !== undefined) return `模型请求失败，稍后重试：${retry.error}`;
	const failure = live?.runFailure;
	if (failure === undefined || failure.reason === "aborted") return undefined;
	const reason = RUN_FAILURE_TEXT[failure.reason];
	return failure.detail === undefined ? reason : `${reason}：${failure.detail}`;
}
