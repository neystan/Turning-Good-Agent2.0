// 网关请求的处理函数。每个请求恰好回一条 result；watch 成功后还会推送 watch.value、watch.ops 和 watch.end。
import { inspect } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	type Conversation,
	type ConversationId,
	type ConversationWatch,
	type Cursor,
	type EntryId,
	type Harness,
	StorageRequestError,
} from "@earendil-works/pi-durable";
import type { ErrorCode, Request, Result, ResultValue, ServerMessage } from "../protocol/messages.ts";
import { listConversations } from "./conversations.ts";
import { DreamingDoc, type DreamingTask, setDreamModel } from "./dreaming/task.ts";
import { RESERVED_REQUEST_PREFIXES } from "./header-line.ts";
import type { McpServices } from "./mcp/services.ts";
import type { Memory } from "./memory/memory.ts";
import type { ModelConfig } from "./model-config.ts";
import { providerForUrl, type ResolvedProvider } from "./models.ts";
import { ROUTER_ID, shownTitle } from "./router/worker.ts";
import { listTasks } from "./tasks.ts";

/** 处理函数用到的后端状态。 */
export type HandlerContext = {
	readonly harness: Harness;
	/** Harness 的时钟（测试里是假时钟）：给 tasks 的回应和记忆整理首次唤醒用。 */
	readonly now: () => number;
	/** 模型配置：列出模型、换模型时先重新读取 models.json。 */
	readonly models: ModelConfig;
	/** MCP 服务由整个后端共用，客户端只能请求重载并查看状态。 */
	readonly mcp: Pick<McpServices, "reload">;
	/** 笔记：取附上记录。 */
	readonly memory: Memory;
	/** 后端装上的整理任务的定义：启用记忆整理时用它建任务（setDreamModel()）。 */
	readonly dreaming: DreamingTask;
	/** 后端是否正在关闭：关闭期间出的错一律回 unavailable。 */
	readonly closing: () => boolean;
	/** 写后端日志。不能写入令牌、密钥和对话内容。 */
	readonly log: (line: string) => void;
};

/** 处理函数眼里的一个连接。 */
export type Peer = {
	/** 发出一条消息，等它交给网络后返回；连接已经断开时直接返回。从不抛错。 */
	send(message: ServerMessage): Promise<void>;
	/** 这个连接开着的 watch，按对话编号。值是建立中的 watch，建立失败时得到 undefined。 */
	readonly watches: Map<number, Promise<ConversationWatch | undefined>>;
	/** 登记一件在请求之外继续进行的工作（watch 结束时的推送）；后端关闭时，等它做完再断开连接。 */
	track(work: Promise<void>): void;
};

type WatchRequest = Extract<Request, { type: "watch" }>;
type UnwatchRequest = Extract<Request, { type: "unwatch" }>;
type SubmitRequest = Extract<Request, { type: "submit" }>;
type AbortRequest = Extract<Request, { type: "abort" }>;
type EntriesRequest = Extract<Request, { type: "entries" }>;
type CreateRequest = Extract<Request, { type: "create" }>;
type SetModelRequest = Extract<Request, { type: "setModel" | "setDreamModel" }>;
type ResolveProviderRequest = Extract<Request, { type: "resolveProvider" }>;
type AddProviderRequest = Extract<Request, { type: "addProvider" }>;
type AttachedNotesRequest = Extract<Request, { type: "attachedNotes" }>;

/** 能预料到的请求错误：带上错误码和给人看的中文说明。 */
class RequestError extends Error {
	readonly code: ErrorCode;

	constructor(code: ErrorCode, message: string) {
		super(message);
		this.name = "RequestError";
		this.code = code;
	}
}

/** 构造一条错误回应。 */
export function errorResult(id: string | null, code: ErrorCode, message: string): Result {
	return { type: "result", id, ok: false, error: { code, message } };
}

/** 处理一个请求，恰好回一条 result。出错时转成协议规定的错误码。 */
export async function handleRequest(context: HandlerContext, peer: Peer, request: Request): Promise<void> {
	try {
		// watch 回 result 之后还要接着推送，所以自己回 result。
		if (request.type === "watch") return await watch(context, peer, request);
		const value = await respond(context, peer, request);
		await peer.send({ type: "result", id: request.id, ok: true, value });
	} catch (error) {
		await peer.send(failure(context, request.id, error));
	}
}

/** 处理 watch 以外的请求，返回回应里的 value。 */
function respond(context: HandlerContext, peer: Peer, request: Exclude<Request, WatchRequest>): Promise<unknown> {
	const { harness } = context;
	switch (request.type) {
		case "unwatch":
			return unwatch(peer, request);
		case "submit":
			return submit(harness, request);
		case "abort":
			return abort(harness, request);
		case "entries":
			return entries(harness, request);
		case "create":
			return create(harness, request);
		case "list":
			return list(harness);
		case "models":
			return listModels(context);
		case "setModel":
		case "setDreamModel":
			return setModel(context, request);
		case "resolveProvider":
			return resolveProvider(request);
		case "addProvider":
			return addProvider(context.models, request);
		case "attachedNotes":
			return attachedNotes(context, request);
		case "usage":
			return usage(harness);
		case "tasks":
			return tasks(harness, context.now());
		case "mcp":
			return reloadMcp(context);
	}
}

/** 关停会中止正在发现的服务、清空连接。不能把关停时的临时状态当成重载结果。 */
async function reloadMcp(context: HandlerContext): Promise<ResultValue["mcp"]> {
	const result = await context.mcp.reload();
	if (context.closing()) throw new RequestError("unavailable", "后端正在关闭");
	return result;
}

/** 把处理请求时的异常转成错误回应。不认识的异常只把详情写进日志，回应里不带。 */
function failure(context: HandlerContext, id: string, error: unknown): Result {
	if (error instanceof RequestError) return errorResult(id, error.code, error.message);
	if (context.closing()) return errorResult(id, "unavailable", "后端正在关闭");
	context.log(`处理请求时出错：${inspect(error)}`);
	return errorResult(id, "internal", "后端内部错误，详情见后端日志");
}

/** 按编号找对话，找不到时报 not_found。 */
async function findConversation(harness: Harness, id: number): Promise<Conversation> {
	const conversation = await harness.conversation(id as ConversationId, BACKGROUND_CONTEXT);
	if (conversation === undefined) throw new RequestError("not_found", `没有编号为 ${id} 的对话`);
	return conversation;
}

/**
 * 开始看一个对话。顺序固定：先回 result，再推送 watch.value，之后才推送 watch.ops；watch 结束时推送 watch.end。
 * 每次推送都等交给网络后才返回，这期间 pi-durable 把新的变化合并起来，所以客户端很慢时后端也不会无限堆积。
 */
async function watch(context: HandlerContext, peer: Peer, request: WatchRequest): Promise<void> {
	const { conversationId } = request;
	if (peer.watches.has(conversationId)) {
		throw new RequestError("already_watching", "这个连接已经在看这个对话");
	}
	// 在第一次 await 之前占好位置：同时到达的第二个 watch 会看到它。
	const opening = openWatch(context.harness, request);
	const slot = opening.catch(() => undefined);
	peer.watches.set(conversationId, slot);
	let handle: ConversationWatch;
	try {
		handle = await opening;
	} catch (error) {
		if (peer.watches.get(conversationId) === slot) peer.watches.delete(conversationId);
		throw error;
	}

	// 记下开始时的视图；之后的每批变化都相对它，watch.value 必须发这一份。
	const initial = handle.value;
	const delivered = Promise.withResolvers<void>();
	handle.start(async (call) => {
		await delivered.promise;
		if (call.kind === "value") {
			await peer.send({ type: "watch.ops", conversationId, ops: call.ops });
		} else {
			// pi-durable 暂时算不出这个对话的视图：watch 还开着，下一批变化会整体替换视图，这里只记日志。
			context.log(`对话 ${conversationId} 的视图暂时出错：${inspect(call.error)}`);
		}
	});
	peer.track(
		handle.closed.then(async (end) => {
			await delivered.promise;
			if (peer.watches.get(conversationId) === slot) peer.watches.delete(conversationId);
			await peer.send({ type: "watch.end", conversationId, reason: end.kind });
		}),
	);
	await peer.send({ type: "result", id: request.id, ok: true, value: null });
	await peer.send({ type: "watch.value", conversationId, value: initial });
	delivered.resolve();
}

/** 找到对话并建立 watch；from 有值时，视图的条目窗口从这一条开始。 */
async function openWatch(harness: Harness, request: WatchRequest): Promise<ConversationWatch> {
	const conversation = await findConversation(harness, request.conversationId);
	const window = request.from === undefined ? undefined : { from: request.from as EntryId };
	return conversation.watch(BACKGROUND_CONTEXT, window);
}

/** 停止看一个对话。watch.end 由 watch 的结束处理推送。 */
async function unwatch(peer: Peer, request: UnwatchRequest): Promise<ResultValue["unwatch"]> {
	const { conversationId } = request;
	const slot = peer.watches.get(conversationId);
	const handle = await slot;
	if (handle === undefined) throw new RequestError("not_watching", "这个连接没在看这个对话");
	// 先让出位置：收到回应后可以马上重新 watch。
	if (peer.watches.get(conversationId) === slot) peer.watches.delete(conversationId);
	await handle.stop();
	return null;
}

/**
 * 提交一条消息。成功只表示消息已经存下，不表示已经回答。
 * 同一对话里 requestId 相同的提交，pi-durable 返回已有的那一个，不会存两次。
 * requestId 不能以后端自己放消息用的前缀开头（RESERVED_REQUEST_PREFIXES），回 bad_request、不存。
 * 发给 Router（#1）的一律排队（followUp），不管客户端要不要插话：Router 每一轮正好回应开发者的一句话，
 * 派活带的就是这一句（阶段文档 C-1 的 6.1，DECISIONS 2026-12-15）。别的对话照客户端说的，省略时插话。
 */
async function submit(harness: Harness, request: SubmitRequest): Promise<ResultValue["submit"]> {
	const reserved = RESERVED_REQUEST_PREFIXES.find((prefix) => request.requestId.startsWith(prefix));
	if (reserved !== undefined) {
		throw new RequestError("bad_request", `/requestId：不能以 ${reserved} 开头，这个前缀留给后端自己送的消息`);
	}
	const conversation = await findConversation(harness, request.conversationId);
	const whenBusy = request.conversationId === ROUTER_ID ? "followUp" : (request.whenBusy ?? "steer");
	const submission = await conversation.submit(
		{ type: "input", content: request.text, requestId: request.requestId, whenBusy },
		BACKGROUND_CONTEXT,
	);
	return { submissionId: submission.id };
}

/** 中止对话当前的工作：撤回排队的输入，中止正在进行的回答，等对话空闲才返回。 */
async function abort(harness: Harness, request: AbortRequest): Promise<ResultValue["abort"]> {
	const conversation = await findConversation(harness, request.conversationId);
	await conversation.abort(BACKGROUND_CONTEXT);
	return null;
}

/** 几条用户消息附上的笔记：只列附上了笔记的条目。对话不存在时报 not_found。 */
async function attachedNotes(
	context: HandlerContext,
	request: AttachedNotesRequest,
): Promise<ResultValue["attachedNotes"]> {
	await findConversation(context.harness, request.conversationId);
	return { items: await context.memory.attachedNotes(request.conversationId, request.entryIds) };
}

/** 分页读取对话的条目。cursor 要原样传回上一页的 next，否则 pi-durable 报 StorageRequestError。 */
async function entries(harness: Harness, request: EntriesRequest): Promise<ResultValue["entries"]> {
	const conversation = await findConversation(harness, request.conversationId);
	const query = request.query as { minEntryId?: EntryId; maxEntryId?: EntryId; order?: "ascending" | "descending" };
	try {
		return await conversation.entries(query, request.limit, request.cursor as Cursor | undefined, BACKGROUND_CONTEXT);
	} catch (error) {
		if (error instanceof StorageRequestError) throw new RequestError("bad_request", "/cursor：不是上一页给出的值");
		throw error;
	}
}

/**
 * 新建一个对话，沿用 modelFrom 这个对话当前的模型。
 * 用户建的对话没有上级任务，所以是无归属的；无归属的新对话的 pi.agent 是空的，模型要在创建时传入。
 * 不按请求去重：CLI 没收到回应时不重发，最多多出一个空对话。
 */
async function create(harness: Harness, request: CreateRequest): Promise<ResultValue["create"]> {
	const source = await findConversation(harness, request.modelFrom);
	const { model } = await source.agent(BACKGROUND_CONTEXT);
	const conversation = await harness.createConversation(
		{ ownership: { kind: "ownerless" }, ...(model === undefined ? {} : { agent: { model } }) },
		BACKGROUND_CONTEXT,
	);
	return { conversationId: conversation.id };
}

/**
 * 列出所有对话，最近有活动的在前。标题按 shownTitle()（阶段文档 C-1 的 6.8）：#1 写 Router，worker 用 Router 起的标题。
 * 标题在列表的那次只读提交之后读：提交里读 worker 的文档会新建它。
 */
async function list(harness: Harness): Promise<ResultValue["list"]> {
	const items = await listConversations(harness);
	return {
		items: await Promise.all(
			items.map(async (item) => ({
				...item,
				title: await shownTitle(harness, item.conversationId as ConversationId, item.title, BACKGROUND_CONTEXT),
			})),
		),
	};
}

/** /tasks 的回应：组头的标题和 /list 一样按 shownTitle()，也是在那次只读提交之后读。 */
async function tasks(harness: Harness, now: number): Promise<ResultValue["tasks"]> {
	const listed = await listTasks(harness, now);
	const groups = await Promise.all(
		listed.groups.map(async (group) => ({
			...group,
			title: await shownTitle(harness, group.conversationId as ConversationId, group.title, BACKGROUND_CONTEXT),
		})),
	);
	return { ...listed, groups };
}

/**
 * 所有对话的用量合计（阶段文档 B-8 的 6.2）：pi-durable 把每个对话的 pi.usage 加起来，包括子 agent 的子对话。
 * 只读，不写任何东西，也不开启 pi-durable 的调度（规范 2.2）。
 */
function usage(harness: Harness): Promise<ResultValue["usage"]> {
	return harness.usage(BACKGROUND_CONTEXT);
}

/**
 * 列出模型：先重新读取 models.json，再按厂商在文件里的顺序列出每个厂商的对话模型。
 * 读取失败时列的是上次读成功的配置，并带上问题列表。
 */
async function listModels({ models: config, harness }: HandlerContext): Promise<ResultValue["models"]> {
	const { problems } = await config.reload();
	const items = config
		.current()
		.getModels()
		.map((model) => ({ provider: model.provider, modelId: model.id }));
	const dreamModel = (await harness.snapshot(DreamingDoc, BACKGROUND_CONTEXT))?.model;
	return { items, ...(problems && { problems: [...problems] }), ...(dreamModel && { dreamModel }) };
}

/** 各后端（按 Harness）设置整理模型的队列，见 setModel()。 */
const dreamQueues = new WeakMap<Harness, Promise<unknown>>();

/**
 * 换模型。整理模型是所有对话共用的一个开关，它的选择和关闭按请求到达的顺序排队，一个做完再做下一个
 * （全仓审阅第 8 项）：选择要先重新读 models.json，关闭不用；不排队的话，先到的选择可能在后到的关闭之后才生效，
 * 把整理重新打开。MCP 的重载也是从读文件到生效一起排队（mcp/services.ts）。对话的模型各管各的，不排队。
 */
function setModel(context: HandlerContext, request: SetModelRequest): Promise<null> {
	if (request.type !== "setDreamModel") return applyModel(context, request);
	const run = (dreamQueues.get(context.harness) ?? Promise.resolve()).then(() => applyModel(context, request));
	dreamQueues.set(
		context.harness,
		run.catch(() => {}),
	);
	return run;
}

/**
 * 对话模型和整理模型共用重新读取、检查模型的逻辑。整理模型不属于某个对话，不改 pi.agent。
 * 对话正在回答时也照做：pi-durable 在准备每一次请求时才取模型，正在进行的那次请求用旧模型答完，之后的用新模型。
 */
async function applyModel(context: HandlerContext, request: SetModelRequest): Promise<null> {
	if (request.model === null) {
		await setDreamModel(context.harness, context.dreaming, null, context.now);
		return null;
	}
	const conversation =
		request.type === "setModel" ? await findConversation(context.harness, request.conversationId) : undefined;
	const { problems } = await context.models.reload();
	const { provider, modelId } = request.model;
	if (context.models.current().getModel(provider, modelId) === undefined) {
		// 刚才重新读取失败时，这个模型可能就在写错的那份文件里，提示去看看。
		const hint = problems === undefined ? "" : "（models.json 有问题，用 /model 看看）";
		throw new RequestError("not_found", `没有模型 ${provider}/${modelId}${hint}`);
	}
	if (conversation === undefined)
		await setDreamModel(context.harness, context.dreaming, { provider, modelId }, context.now);
	else await conversation.configure({ model: { provider, modelId } }, BACKGROUND_CONTEXT);
	return null;
}

/** 认地址：按主机名把接口地址对应到厂商，不读也不写文件。地址不对、对应多个内置厂商时回 bad_request。 */
async function resolveProvider(request: ResolveProviderRequest): Promise<ResultValue["resolveProvider"]> {
	const { provider, builtin } = resolved(request.baseUrl);
	return { provider, builtin };
}

/**
 * 添加厂商：认地址，检查模型 ID 填得对不对，再写进 models.json，写好后马上能用。
 * 密钥只在这个请求里出现：这里不写日志，回应和报错里也不带它。
 */
async function addProvider(config: ModelConfig, request: AddProviderRequest): Promise<ResultValue["addProvider"]> {
	const { provider, builtin } = resolved(request.baseUrl);
	if (builtin && request.modelIds !== undefined) throw new RequestError("bad_request", "内置厂商不用填模型 ID");
	if (!builtin && request.modelIds === undefined) throw new RequestError("bad_request", "自定义厂商要填模型 ID");
	if (config.add === undefined) throw new RequestError("unavailable", "这个后端用的是固定的模型，不能添加厂商");
	const result = await config.add({
		provider,
		builtin,
		baseUrl: request.baseUrl.trim(),
		apiKey: request.apiKey,
		modelIds: request.modelIds ?? [],
	});
	if (!result.ok) {
		const lines = result.problems.map((problem) => `  ${problem}`).join("\n");
		throw new RequestError("invalid_config", `models.json 有问题，先改好再添加：\n${lines}`);
	}
	return { provider, created: result.created };
}

/** 按地址认出厂商，认不出时报 bad_request。 */
function resolved(baseUrl: string): Extract<ResolvedProvider, { ok: true }> {
	const result = providerForUrl(baseUrl);
	if (!result.ok) throw new RequestError("bad_request", result.message);
	return result;
}
