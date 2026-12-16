// 前后端之间的消息格式，两端共用。
// CLI 发来的请求用 pi-schema 描述，后端用 parseRequest() 校验；后端发出的回应和推送只用类型描述，
// 内容是 pi-durable 自己的类型，运行时不依赖 pi-durable。
import type { Op } from "@earendil-works/chord/delta";
import type { ConversationView, Cursor, EntryRecord, Page, UsageState, WatchEnd } from "@earendil-works/pi-durable";
import {
	arr,
	compile,
	int,
	lit,
	map,
	nullable,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	union,
	unknown,
	type ValidationError,
} from "@earendil-works/pi-schema";

/** 单条消息（一帧）最多多少字节。后端收到更大的消息时断开这个连接（关闭码 1009），CLI 发送前按它检查。 */
export const MAX_MESSAGE_BYTES = 1024 * 1024;

/**
 * 对话编号和条目编号：不超过 JavaScript 最大安全整数（2^53 − 1）的正整数。更大的数不精确，pi-durable 收到会抛 RangeError，
 * 在这里就当作字段不对，回 bad_request。存储分配的编号不会这么大。
 */
const PositiveId = int({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
/** 请求编号、requestId 和消息文字：非空字符串。 */
const NonEmpty = str({ minLength: 1 });

const WatchRequest = obj({ type: lit("watch"), id: NonEmpty, conversationId: PositiveId, from: opt(PositiveId) });
const UnwatchRequest = obj({ type: lit("unwatch"), id: NonEmpty, conversationId: PositiveId });
const SubmitRequest = obj({
	type: lit("submit"),
	id: NonEmpty,
	conversationId: PositiveId,
	requestId: NonEmpty,
	text: NonEmpty,
	whenBusy: opt(oneOf(["steer", "followUp"])),
});
const AbortRequest = obj({ type: lit("abort"), id: NonEmpty, conversationId: PositiveId });
const EntriesRequest = obj({
	type: lit("entries"),
	id: NonEmpty,
	conversationId: PositiveId,
	query: obj({
		minEntryId: opt(PositiveId),
		maxEntryId: opt(PositiveId),
		order: opt(oneOf(["ascending", "descending"])),
	}),
	limit: int({ minimum: 1, maximum: 200 }),
	cursor: opt(map(unknown())),
});
const CreateRequest = obj({ type: lit("create"), id: NonEmpty, modelFrom: PositiveId });
const ListRequest = obj({ type: lit("list"), id: NonEmpty });
/** 一个模型：厂商 ID 和模型 ID。 */
const ModelRefSchema = obj({ provider: NonEmpty, modelId: NonEmpty });
const ModelsRequest = obj({ type: lit("models"), id: NonEmpty });
const SetModelRequest = obj({ type: lit("setModel"), id: NonEmpty, conversationId: PositiveId, model: ModelRefSchema });
const SetDreamModelRequest = obj({ type: lit("setDreamModel"), id: NonEmpty, model: nullable(ModelRefSchema) });
const ResolveProviderRequest = obj({ type: lit("resolveProvider"), id: NonEmpty, baseUrl: NonEmpty });
/** 添加厂商：内置厂商不带 modelIds，自定义厂商至少带一个模型 ID。密钥只出现在这个请求里。 */
const AddProviderRequest = obj({
	type: lit("addProvider"),
	id: NonEmpty,
	baseUrl: NonEmpty,
	apiKey: NonEmpty,
	modelIds: opt(arr(NonEmpty, { minItems: 1 })),
});

/** 取几条用户消息附上的笔记（阶段文档 B-5 的 6.7）：最多 200 个条目编号。 */
const AttachedNotesRequest = obj({
	type: lit("attachedNotes"),
	id: NonEmpty,
	conversationId: PositiveId,
	entryIds: arr(PositiveId, { minItems: 1, maxItems: 200 }),
});

/** 所有对话的用量合计（阶段文档 B-8 的 6.2）。 */
const UsageRequest = obj({ type: lit("usage"), id: NonEmpty });
/** 所有对话里还没做完的后台的活（阶段文档 B-8 的 6.3）。 */
const TasksRequest = obj({ type: lit("tasks"), id: NonEmpty });
/** 重读整个后端共用的 mcp.json，配置只从后端磁盘取得。 */
const McpRequest = obj({ type: lit("mcp"), id: NonEmpty });

const RequestSchema = union([
	WatchRequest,
	UnwatchRequest,
	SubmitRequest,
	AbortRequest,
	EntriesRequest,
	CreateRequest,
	ListRequest,
	ModelsRequest,
	SetModelRequest,
	SetDreamModelRequest,
	ResolveProviderRequest,
	AddProviderRequest,
	AttachedNotesRequest,
	UsageRequest,
	TasksRequest,
	McpRequest,
]);
const requestValidator = compile(RequestSchema);

/** CLI 发给后端的请求。 */
export type Request = Static<typeof RequestSchema>;
export type RequestType = Request["type"];
/** 去掉 id 的请求：id 由发送方在发出时编号。 */
export type RequestBody = Request extends infer R ? (R extends Request ? Omit<R, "id"> : never) : never;

/** 各种请求成功时，回应里 value 的内容。 */
export type ResultValue = {
	watch: null;
	unwatch: null;
	submit: { submissionId: number };
	abort: null;
	/** pi-durable 的一页条目：{ items, next? }。 */
	entries: Page<EntryRecord, Cursor>;
	/** 新对话的编号。 */
	create: { conversationId: number };
	/** 所有对话，最近有活动的在前。 */
	list: { items: ConversationSummary[] };
	/**
	 * models.json 里所有厂商的对话模型，按厂商在文件里的顺序。重新读取 models.json 失败时带上 problems
	 * （每条是"字段位置：原因"，不带字段的值），这时列的是上次读成功的配置里的模型。已选整理模型时另带 dreamModel。
	 */
	models: { items: ModelRef[]; problems?: string[]; dreamModel?: ModelRef };
	setModel: null;
	setDreamModel: null;
	/** 接口地址对应的厂商：内置厂商用它的 ID，自定义厂商的名字是地址的主机名。 */
	resolveProvider: { provider: string; builtin: boolean };
	/** 写进 models.json 的厂商；created 表示是不是新加的，原来就有时是换了密钥。 */
	addProvider: { provider: string; created: boolean };
	/** 请求里的条目中附上了笔记的那些，每条附着的笔记；没附上的不列。 */
	attachedNotes: { items: { entryId: number; notes: AttachedNoteSummary[] }[] };
	/**
	 * 所有对话的用量合计，就是 pi-durable 的 Harness.usage()：每个对话的 pi.usage 加起来，包括子 agent 的子对话。
	 * models 按"厂商/模型"，tools 按工具名，每项是累计的 token 和费用（pi-ai 的 Usage）。
	 */
	usage: UsageState;
	/**
	 * 所有对话里还在等的定时任务、还在跑的后台命令、正在干活的子 agent，按为哪个对话干活分组，组的先后和 list 一样。
	 * now 是后端（Harness）的时钟，"跑了多久""做了多久"按它算，不用 CLI 自己的时钟。
	 */
	tasks: { now: number; groups: TaskGroup[] };
	/** 有 problems 表示整份配置未生效，items 仍列出当前有效的服务。 */
	mcp: { items: McpStatus[]; problems?: string[] };
};

/** 一个服务可公开的状态。只返回工具数和安全的诊断，不传启动参数、服务地址和密钥。 */
export type McpStatus = {
	name: string;
	type: "http" | "stdio";
	connected: boolean;
	tools: number;
	problems: string[];
};

/** /tasks 里的一组：为这个对话干活的任务，先定时任务（按下次的时间）、再后台命令（按编号）、再子 agent（按开始的时间）。 */
export type TaskGroup = {
	conversationId: number;
	/** 和 list 里的一样，见 ConversationSummary 的 title。 */
	title: string;
	tasks: TaskItem[];
};

/**
 * /tasks 里的一项。id 是带字母的编号（s5200、b5300、a5400），时间都是 Harness 时钟的毫秒数；
 * 内容、命令、消息的空白（包括换行）合成一个空格，最多 200 个字。
 * - schedule：定时任务。next 是这一次的原定时间；delivering 表示到点了、正在送出。
 * - command：后台命令。startedAt 是起它的时间，timeoutSeconds 是最多跑多久。
 * - subagent：在干活的子 agent。since 是它手上最早的那条消息送出的时间，message 是那条消息。
 */
export type TaskItem =
	| {
			kind: "schedule";
			id: string;
			recurring: boolean;
			cron: string;
			next: number;
			delivering: boolean;
			content: string;
	  }
	| { kind: "command"; id: string; startedAt: number; timeoutSeconds: number; command: string }
	| { kind: "subagent"; id: string; since: number; message: string };

/** 附在一条用户消息后面的一条笔记：编号和内容（附上那一刻的原文）。 */
export type AttachedNoteSummary = { id: string; content: string };

/** 一个模型：厂商 ID 和模型 ID，和 pi-durable 的 ModelRef 形状相同。 */
export type ModelRef = Static<typeof ModelRefSchema>;

/** 对话列表里的一项。 */
export type ConversationSummary = {
	conversationId: number;
	/**
	 * #1 是"Router"；Router 起过标题的 worker 用那个标题；其余的（开发者 /new 建的）是第一条用户消息的开头，
	 * 最多 50 个字，还没有用户消息时为空字符串。
	 */
	title: string;
	/** 最近一条消息的时间（Unix 毫秒）；还没有消息时省略。回答取的是开始请求模型的时间。 */
	lastActivity?: number;
	/** 是否正在回答：pi.live 里有 run。 */
	busy: boolean;
};

/** invalid_config：models.json 有问题，不能添加厂商。 */
export type ErrorCode =
	| "bad_request"
	| "not_found"
	| "already_watching"
	| "not_watching"
	| "invalid_config"
	| "unavailable"
	| "internal";

/** 后端对一个请求的回应，用 id 和请求配对；拿不到请求编号时 id 为 null。 */
export type Result =
	| { type: "result"; id: string | null; ok: true; value: unknown }
	| { type: "result"; id: string | null; ok: false; error: { code: ErrorCode; message: string } };

/** 订阅结束的原因，就是 pi-durable 的 WatchEnd 的 kind。 */
export type WatchEndReason = WatchEnd["kind"];

/** 后端主动推送的消息，不对应任何请求。 */
export type Push =
	| { type: "watch.value"; conversationId: number; value: ConversationView }
	| { type: "watch.ops"; conversationId: number; ops: readonly Op[] }
	| { type: "watch.end"; conversationId: number; reason: WatchEndReason }
	/** 一条用户消息附上了笔记，或者删笔记让它附着的笔记变了；notes 为空表示这条消息后面不再附任何笔记。 */
	| { type: "notes.attached"; conversationId: number; entryId: number; notes: AttachedNoteSummary[] };

/** 后端发给 CLI 的所有消息。 */
export type ServerMessage = Result | Push;

export type ParsedRequest = { ok: true; request: Request } | { ok: false; id: string | null; message: string };

/** 把收到的一帧文字解析成请求；解析不了时，给出中文原因和能取到的请求编号（取不到为 null）。 */
export function parseRequest(text: string): ParsedRequest {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return { ok: false, id: null, message: "不是合法的 JSON" };
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return { ok: false, id: null, message: "消息必须是一个 JSON 对象" };
	}
	if (requestValidator.check(value)) return { ok: true, request: value };
	const { id } = value as { id?: unknown };
	return {
		ok: false,
		id: typeof id === "string" && id !== "" ? id : null,
		message: requestValidator.errors(value).map(describeError).join("；"),
	};
}

/** pi-schema 报错的 keyword 对应的中文原因；没列出的沿用它的英文说明。 */
const KEYWORD_TEXT: Readonly<Record<string, string>> = {
	required: "缺少这个字段",
	additionalProperties: "不认识的字段",
	type: "类型不对",
	minimum: "超出允许的范围",
	maximum: "超出允许的范围",
	minLength: "不能为空",
	minItems: "至少要有一项",
	maxItems: "超出允许的项数",
	enum: "取值不对",
	anyOf: "不认识的消息种类",
};

/** 把一条校验错误写成"字段位置：原因"。只说位置和原因，不带字段的值，避免把消息内容写进回应。 */
function describeError(error: ValidationError): string {
	return `${error.path}：${KEYWORD_TEXT[error.keyword] ?? error.message}`;
}
