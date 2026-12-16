// 后端写、CLI 读的另外两样东西的形状（请求和回应的格式在 messages.ts）：各工具结果里给界面看的 details，
// 和 Router 对话里回报条目的种类名、data。后端用 satisfies 按这里的类型写，CLI 按这里的字段名读：改字段要先改这里，
// 哪一边没跟上，编译就报错。只有类型和几个名字，不引任何包。
// tga.db 里存着以前写下的结果，形状可能是旧的，所以 CLI 读的时候仍然逐个字段查类型；这里的类型只管现在写出来的。

/** worker（Router 的工具）：新建、发、停带着 worker 的编号和标题，发的时候改了标题另带原来的标题；列出带个数。 */
export type WorkerDetails =
	| { action: "new"; id: number; title: string }
	| { action: "send"; id: number; title: string; renamedFrom?: string }
	| { action: "stop"; id: number; title: string; stopped: boolean }
	| { action: "list"; count: number };

/** subagent：id 是带字母的编号（a5400），conversationId 是子对话的编号；停的时候 stopped 为 false 表示它本来就没在做事。 */
export type SubagentDetails =
	| { action: "spawn" | "send"; id: string; conversationId: number }
	| { action: "stop"; id: string; conversationId: number; stopped: boolean };

/** schedule：id 是带字母的编号（s5200），next 是下一次的时间（毫秒）；列出带个数。 */
export type ScheduleDetails =
	| { action: "create"; id: string; recurring: boolean; cron: string; next: number; content: string }
	| { action: "list"; count: number }
	| { action: "cancel"; id: string; recurring: boolean; cron: string; content: string };

/**
 * note：scope 是 global 或对话编号。记的时候已有相同的一条带 duplicate，改的时候内容没变带 unchanged，
 * 改了带 previous（改之前的内容）。
 */
export type NoteDetails = {
	action: "add" | "edit" | "delete";
	id: string;
	scope: "global" | number;
	content: string;
	duplicate?: true;
	unchanged?: true;
	previous?: string;
};

/** recall：搜笔记、搜对话带关键词和找到几条；看前后文带看的是哪个对话的哪一段（条目 from 到 to，共 count 条消息）。 */
export type RecallDetails =
	| { action: "search_notes" | "search_history"; query: string; count: number }
	| { action: "read_history"; entryId: number; conversationId: number; from: number; to: number; count: number };

/** web_search：结果条数。 */
export type WebSearchDetails = { results: number };

/** web_fetch：最后读到的网址、怎么读的、正文有没有截断；有标题时带标题，截断而且全文存成了时带文件的相对路径。 */
export type WebFetchDetails = {
	url: string;
	via: "direct" | "jina";
	truncated: boolean;
	title?: string;
	file?: string;
};

/** edit_tga_md：加上的行、删掉的行（原文）和改完以后的字符数。 */
export type TgaMdDetails = { added: string[]; removed: string[]; chars: number };

/** 转到后台跑的 bash：id 是带字母的编号（b5300），log 是输出文件的路径，timeoutSeconds 是最多跑多久。 */
export type BackgroundBashDetails = { background: true; id: string; log: string; timeoutSeconds: number };

/** 配置的 MCP 工具：一行预览。 */
export type McpDetails = { mcpPreview: string };

/** 回报条目的种类：开发者直接在 worker 里说的话。 */
export const WORKER_INPUT_ENTRY = "tga.worker-input";
/** 回报条目的种类：worker 回答了一轮。 */
export const WORKER_ANSWER_ENTRY = "tga.worker-answer";
/** 回报条目的种类：Router 派的那句没答成。 */
export const WORKER_FAILED_ENTRY = "tga.worker-failed";

/** 这一轮是怎么来的：Router 派的、开发者直接说的、定时任务、后台命令、子 agent 送回的。 */
export type ReportCause = "router" | "direct" | "schedule" | "background" | "subagent";

/** tga.worker-input 的 data：哪个 worker、它的标题、那条消息在 worker 里的条目编号和原话。 */
export type WorkerInputData = { worker: number; title: string; entry: number; text: string };

/** tga.worker-answer 的 data：answer 是回答在 worker 里的条目编号，causeId 是起因的编号（s5200 这样），text 是回答的文字。 */
export type WorkerAnswerData = {
	worker: number;
	title: string;
	answer: number;
	cause: ReportCause;
	causeId?: string;
	text: string;
};

/** tga.worker-failed 的 data：reason 是写成中文的原因。 */
export type WorkerFailedData = { worker: number; title: string; reason: string };

/** Router 给 worker 的备注里"范围"一栏的开头：派活的消息里这样写，CLI 在 worker 的调用行下面也这样写。 */
export const SCOPE_LABEL = "范围：";
/** 备注里"背景"一栏的开头。 */
export const BACKGROUND_LABEL = "背景：";
