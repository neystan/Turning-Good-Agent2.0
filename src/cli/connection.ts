// CLI 和后端之间的连接与同步，不依赖界面。
// 负责握手、请求和回应配对、心跳超时、断线重连、按输入顺序发送消息，新建、列出和切换对话，列出模型、换模型和添加厂商，
// 以及读取所有对话的用量合计和后台的任务；
// 用 ConversationTranscript 维护当前对话要显示的内容。
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { applyImmutable } from "@earendil-works/chord/delta";
import { ConversationTranscript, type ConversationView, type TranscriptView } from "@earendil-works/pi-durable";
import { type ClientOptions, WebSocket } from "ws";
import {
	type AttachedNoteSummary,
	type ConversationSummary,
	MAX_MESSAGE_BYTES,
	type ModelRef,
	type RequestBody,
	type Result,
	type ResultValue,
	type ServerMessage,
} from "../protocol/messages.ts";

/** 超过这么久没收到后端的 ping，就当作断线。后端每 30 秒 ping 一次。 */
const HEARTBEAT_TIMEOUT_MS = 45_000;
/** 主动断开时等后端回应关闭的最长时间，超时就直接断开，退出不会因为后端没回应而卡住（ws 默认等 30 秒）。 */
const CLOSE_TIMEOUT_MS = 1000;
/** 重连间隔的上限。 */
const MAX_RECONNECT_DELAY_MS = 30_000;
const REJECTED_TEXT = "令牌被拒绝：把配置文件里的 token 换成后端数据目录里 token 文件的内容，再重新打开 tga cli";
/** 常见的网络错误代号对应的中文说明，用在连不上的原因里；其他代号原样显示。 */
const NETWORK_ERRORS: Readonly<Record<string, string>> = {
	ECONNREFUSED: "连接被拒绝",
	ECONNRESET: "连接被断开",
	ETIMEDOUT: "连接超时",
	ENOTFOUND: "找不到这个主机",
	EAI_AGAIN: "找不到这个主机",
};
const SWITCHING_TEXT = "正在切换对话，稍后再试";
/**
 * 一条消息的文字最多多少字节，按 JSON 转义后的 UTF-8 算（比如换行要写成两个字节的 \n）。整条 submit 请求超过
 * 后端的上限时，后端会断开连接，重连后重发又被断开，所以发送前检查；这里给请求的其余字段留出 1 KiB。
 */
export const MAX_TEXT_BYTES = MAX_MESSAGE_BYTES - 1024;
const TOO_LONG_TEXT = "消息太长，没有发送：一条消息最多约 1 MB（大约 35 万个汉字）";
/** 根对话的编号：pi-durable 的根对话总是 1，后端启动时确保它存在。记下的对话找不到时改看它。 */
const ROOT_CONVERSATION = 1;
/** 一次 attachedNotes 请求最多问这么多条用户消息（和后端的上限一致）。 */
const ATTACHED_BATCH = 200;

/** 第 attempt 次重连（从 0 数）之前等多久：1、2、4、8、16 秒，之后一直是 30 秒。 */
export function reconnectDelay(attempt: number): number {
	return Math.min(1000 * 2 ** attempt, MAX_RECONNECT_DELAY_MS);
}

/** 把网络错误写成连不上的原因：常见的代号写中文说明，括号里带上代号；其他代号原样写；没有代号时用错误的说明。 */
function networkReason(error: Error): string {
	const code = (error as NodeJS.ErrnoException).code;
	if (code === undefined) return error.message;
	const text = NETWORK_ERRORS[code];
	return text === undefined ? code : `${text}（${code}）`;
}

/**
 * 连接状态。
 * - connecting：还没连上过，正在连接或等待重试；
 * - connected：已连上，并且对话订阅成功；
 * - reconnecting：连上过，断开后正在重连；
 * - rejected：令牌被拒绝，不再重试。
 */
export type ConnectionStatus = "connecting" | "connected" | "reconnecting" | "rejected";

/** 还没被后端确认的消息。waiting：等待发送；unconfirmed：已经发出，还没收到回应。 */
export type PendingMessage = {
	readonly requestId: string;
	readonly text: string;
	readonly status: "waiting" | "unconfirmed";
};

/** 界面需要的全部状态。每次变化都换一个新对象。 */
export type ConnectionState = {
	readonly status: ConnectionStatus;
	/** 当前看的对话的编号。 */
	readonly conversationId: number;
	/** 当前对话要显示的内容；还没收到过后端的视图时为 undefined。断线期间保留断线前的内容，切换时清空。 */
	readonly view: TranscriptView | undefined;
	/** 待发列表，按输入顺序。 */
	readonly pending: readonly PendingMessage[];
	/** 最近一次失败的原因；之后再有请求成功时清除。 */
	readonly error: string | undefined;
	/**
	 * 最近一次没连上或连接断开的原因（比如隧道没开时的"连接被拒绝"），订阅成功时清除。
	 * 和 error 分开放：界面先显示 error，免得把"不确定是否已经保存"这类提示盖掉。
	 */
	readonly connectFailure: string | undefined;
	/**
	 * 当前对话里各条用户消息附上的笔记，按条目编号（阶段文档 B-5 的 6.7）；没附上的不在里面。
	 * 切换对话时清空。每次变化都换一个新的 Map。
	 */
	readonly attachedNotes: ReadonlyMap<number, readonly AttachedNoteSummary[]>;
};

export type ConnectionOptions = {
	/** 后端地址，ws:// 或 wss:// 开头。 */
	readonly url: string;
	readonly token: string;
	/** 一开始看的对话，通常是 config.json 里记下的那个。 */
	readonly conversationId: number;
	/** 状态每次变化时调用。 */
	readonly onChange?: (state: ConnectionState) => void;
	/** 当前对话换了、并且订阅成功时调用，用来写回 config.json。失败时把原因显示在状态栏，不影响切换。 */
	readonly onConversationChange?: (conversationId: number) => Promise<void>;
};

/** 要添加的厂商：接口地址、密钥，自定义厂商还有模型 ID。和 addProvider 请求的内容一样。 */
export type NewProvider = Omit<Extract<RequestBody, { type: "addProvider" }>, "type">;

export type Connection = {
	readonly state: ConnectionState;
	/**
	 * 把一条消息加进待发列表：已连接时立即发出，否则连上后按输入顺序发出。返回是否加进去了：
	 * 空字符串和正在关闭时不加；令牌被拒以后不加（失败原因仍是被拒的说明）；正在新建或切换对话时、
	 * 太长的消息也不加，并设置 error。
	 */
	send(text: string): boolean;
	/** 中止对话当前的工作。没连上或失败时设置 error。 */
	abort(): Promise<void>;
	/** 列出所有对话，最近有活动的在前。没连上或失败时设置 error，返回 undefined。 */
	list(): Promise<ConversationSummary[] | undefined>;
	/** 新建一个对话（沿用当前对话的模型），然后切过去。不能新建或失败时设置 error。 */
	create(): Promise<void>;
	/** 切换到另一个对话。目标就是当前对话时什么都不做；不能切换或失败时设置 error。 */
	switchTo(conversationId: number): Promise<void>;
	/**
	 * 列出 models.json 里所有厂商的模型（后端先重新读取这个文件）；文件有问题时 problems 列出问题，模型是上次读成功的。
	 * 没连上或失败时设置 error，返回 undefined。
	 */
	models(): Promise<ResultValue["models"] | undefined>;
	/** 把当前对话的模型换成 model；换好后状态里的模型随后端推送更新。不能换或失败时设置 error。 */
	setModel(model: ModelRef): Promise<void>;
	/** 选择所有对话共用的整理模型。成功返回 true，失败时设置 error。 */
	setDreamModel(model: ModelRef | null): Promise<boolean>;
	/**
	 * 识别接口地址对应的厂商，不读也不写 models.json。没连上或认不出时设置 error，返回 undefined。
	 * signal 中止以后（添加框按了 Esc），结果回来也不管：不改 error，返回 undefined。
	 */
	resolveProvider(baseUrl: string, signal?: AbortSignal): Promise<ResultValue["resolveProvider"] | undefined>;
	/**
	 * 添加厂商或更换密钥，写进 models.json，不自动换模型。没连上或失败时设置 error，返回 undefined。
	 * 密钥只出现在发出的请求里，不写进状态、提示或任何文件。
	 */
	addProvider(entry: NewProvider): Promise<ResultValue["addProvider"] | undefined>;
	/** 所有对话的用量合计（后端的 Harness.usage()）。没连上或失败时设置 error，返回 undefined。 */
	usage(): Promise<ResultValue["usage"] | undefined>;
	/** 所有对话里还没做完的后台的活，按对话分组。没连上或失败时设置 error，返回 undefined。 */
	tasks(): Promise<ResultValue["tasks"] | undefined>;
	/** 重新加载所有对话共用的 MCP 服务，返回状态和诊断。断线后不自动重发。 */
	mcp(): Promise<ResultValue["mcp"] | undefined>;
	/** 断开并停止重连，丢弃待发列表。连接关闭后完成。 */
	close(): Promise<void>;
};

/** 连接后端并开始同步。断线后自动重连，直到调用 close() 或令牌被拒绝。地址写错时直接抛出异常。 */
export function openConnection(options: ConnectionOptions): Connection {
	const { url, token } = options;
	/** 当前看的对话。只在切换和改看根对话时变化，变化时本地视图和 transcript 一起换掉。 */
	let conversationId = options.conversationId;
	/** 上一次交给 onConversationChange 记下的对话。 */
	let remembered = conversationId;
	let state: ConnectionState = {
		status: "connecting",
		conversationId,
		view: undefined,
		pending: [],
		error: undefined,
		connectFailure: undefined,
		attachedNotes: new Map(),
	};
	/** 当前的连接；关闭后为 undefined，直到下一次重连。 */
	let socket: WebSocket | undefined;
	/** 当前这次连接出了什么问题；连接关闭时写进状态的 connectFailure。每次发起连接时清空。 */
	let attemptFailure: string | undefined;
	/** 等待回应的请求，按请求编号。 */
	const waiting = new Map<string, PromiseWithResolvers<Result>>();
	let nextId = 1;
	/** 下一次重连是第几次（从 0 数），订阅成功后归零。 */
	let attempt = 0;
	let everConnected = false;
	let rejected = false;
	let closing = false;
	const closed = Promise.withResolvers<void>();
	let retryTimer: NodeJS.Timeout | undefined;
	let heartbeatTimer: NodeJS.Timeout | undefined;
	/** 后端视图的本地副本：收到 watch.value 时替换，收到 watch.ops 时更新。 */
	let raw: ConversationView | undefined;
	let sending = false;
	let filling = false;
	/** 正在新建或切换对话：同一时间只做一件。 */
	let switching = false;
	let transcript = newTranscript(conversationId);
	/** 当前对话里已经问过附上记录的用户消息（条目编号）。切换对话、重新订阅时清空，重新问一遍。 */
	let askedNotes = new Set<number>();
	/** 收到过几次 notes.attached 推送；每条用户消息记下最后一次推送是第几次，用来认出比推送早的回应。 */
	let notePushes = 0;
	const pushedNotes = new Map<number, number>();

	/** 为一个对话新建 ConversationTranscript：补缺口时读的是这个对话的条目，切换以后也不会读错。 */
	function newTranscript(id: number): ConversationTranscript {
		return new ConversationTranscript(async (query, limit) => {
			const result = await request({ type: "entries", conversationId: id, query, limit });
			if (!result.ok) throw new Error(result.error.message);
			return result.value as ResultValue["entries"];
		});
	}

	/** 更新状态并通知界面。 */
	function update(patch: Partial<ConnectionState>): void {
		state = { ...state, ...patch };
		options.onChange?.(state);
	}

	/** 改看 id 这个对话：清空本地视图，换一个新的 transcript。旧对话还在路上的推送和补缺口结果都会被丢掉。 */
	function showConversation(id: number): void {
		conversationId = id;
		raw = undefined;
		transcript = newTranscript(id);
		askedNotes = new Set();
		pushedNotes.clear();
		update({ conversationId: id, view: undefined, attachedNotes: new Map() });
	}

	/**
	 * 问后端：视图里还没问过的用户消息附上了哪些笔记（每次最多 ATTACHED_BATCH 条）。回应里没列的就是没附上；
	 * 回应发出以后又收到了某条的推送，以推送为准，不拿回应覆盖。问失败了（断线等），下次视图更新时再问。
	 */
	function askAttachedNotes(): void {
		if (state.status !== "connected") return;
		const ids: number[] = [];
		for (const item of state.view?.items ?? []) {
			if (item.kind === "entry" && item.entry.kind === "pi.user" && !askedNotes.has(item.entry.id)) {
				ids.push(item.entry.id);
			}
		}
		const asked = askedNotes;
		const owner = conversationId;
		for (let start = 0; start < ids.length; start += ATTACHED_BATCH) {
			const entryIds = ids.slice(start, start + ATTACHED_BATCH);
			for (const id of entryIds) asked.add(id);
			const sentAt = notePushes;
			const retryLater = () => {
				for (const id of entryIds) asked.delete(id);
			};
			request({ type: "attachedNotes", conversationId: owner, entryIds }).then((result) => {
				if (owner !== conversationId || asked !== askedNotes) return;
				if (!result.ok) return retryLater();
				const next = new Map(state.attachedNotes);
				const listed = new Map(
					(result.value as ResultValue["attachedNotes"]).items.map((item) => [item.entryId, item.notes]),
				);
				// 按这次问的每一条更新：回应里列了的换上，没列的去掉（断线期间删掉的笔记，重连再问时就不在回应里了）。
				for (const id of entryIds) {
					if ((pushedNotes.get(id) ?? -1) > sentAt) continue;
					const notes = listed.get(id);
					if (notes === undefined) next.delete(id);
					else next.set(id, notes);
				}
				update({ attachedNotes: next });
			}, retryLater);
		}
	}

	/** 订阅成功后记下当前对话：和上次记下的不同时交给 onConversationChange，失败时设置 error。 */
	function remember(): void {
		if (conversationId === remembered) return;
		remembered = conversationId;
		options.onConversationChange?.(conversationId).catch((error: unknown) => {
			update({ error: `没能记下当前对话：${error instanceof Error ? error.message : String(error)}` });
		});
	}

	/** 建立一次连接。连接关闭后，除非已经 close() 或令牌被拒绝，按重连间隔再来一次。 */
	function connect(): void {
		// ws 8.23 支持 closeTimeout，@types/ws 8.18 还没有这个字段，所以先放进一个变量再传。
		const wsOptions: ClientOptions & { closeTimeout: number } = {
			headers: { Authorization: `Bearer ${token}` },
			closeTimeout: CLOSE_TIMEOUT_MS,
		};
		const current = new WebSocket(url, wsOptions);
		socket = current;
		attemptFailure = undefined;
		// 握手卡住也算断线，所以从发起连接就开始计时。
		resetHeartbeat(current);
		current.on("unexpected-response", (_request, response) => {
			// 401、403 说明令牌不对，重试也没用；其他状态码（比如后端正在关闭时的 503）照常重连。
			// 走 SSH 隧道时中间没有会回 HTTP 状态的设备，401、403 只会来自后端。
			if (response.statusCode === 401 || response.statusCode === 403) rejected = true;
			else attemptFailure = `后端回了 HTTP ${response.statusCode}`;
			current.terminate();
		});
		current.on("open", () => void subscribe(current));
		current.on("ping", () => {
			if (current === socket) resetHeartbeat(current);
		});
		current.on("message", (data) => receive(current, data.toString()));
		// 出错之后一定有 close 事件，统一在那里处理；这里只记下原因，也避免没人监听的 error 让进程崩溃。
		current.on("error", (error) => {
			if (current === socket) attemptFailure ??= networkReason(error);
		});
		current.on("close", () => onClose(current));
	}

	/** 重新开始心跳计时：到时还没收到 ping，就断开连接，走重连流程。 */
	function resetHeartbeat(current: WebSocket): void {
		clearTimeout(heartbeatTimer);
		heartbeatTimer = setTimeout(() => {
			if (current === socket) attemptFailure = `超过 ${HEARTBEAT_TIMEOUT_MS / 1000} 秒没有收到后端的消息`;
			current.terminate();
		}, HEARTBEAT_TIMEOUT_MS);
	}

	/**
	 * 握手成功后订阅当前对话，从本地已有内容之后开始；成功后开始发送待发列表，失败就断开重连。
	 * 当前对话不存在了（比如重置过数据目录）时，改看根对话，并提示一行。
	 */
	async function subscribe(current: WebSocket): Promise<void> {
		resetHeartbeat(current);
		let result: Result;
		let notice: string | undefined;
		try {
			result = await request({ type: "watch", conversationId, from: transcript.resume?.from });
			if (current !== socket) return;
			if (!result.ok && result.error.code === "not_found" && conversationId !== ROOT_CONVERSATION) {
				notice = `对话 #${conversationId} 不存在，已改看 #${ROOT_CONVERSATION}`;
				showConversation(ROOT_CONVERSATION);
				result = await request({ type: "watch", conversationId: ROOT_CONVERSATION });
			}
		} catch {
			return; // 连接已断开，close 事件会安排重连。
		}
		if (current !== socket) return;
		if (!result.ok) {
			update({ error: `订阅对话失败：${result.error.message}` });
			current.terminate();
			return;
		}
		attempt = 0;
		everConnected = true;
		// 断线期间的推送收不到：重新订阅以后把视图里的用户消息再问一遍。
		askedNotes = new Set();
		update({ status: "connected", error: notice, connectFailure: undefined });
		remember();
		askAttachedNotes();
		void flush();
	}

	/** 在当前连接上发出一个请求，等到同一编号的回应。没有连接或连接断开时失败。 */
	function request(body: RequestBody): Promise<Result> {
		const current = socket;
		if (current?.readyState !== WebSocket.OPEN) return Promise.reject(new Error("连接断开"));
		const id = String(nextId++);
		const waiter = Promise.withResolvers<Result>();
		waiting.set(id, waiter);
		current.send(JSON.stringify({ ...body, id }));
		return waiter.promise;
	}

	/** 处理后端发来的一条消息。 */
	function receive(current: WebSocket, text: string): void {
		if (current !== socket) return;
		let message: ServerMessage;
		try {
			message = JSON.parse(text) as ServerMessage;
		} catch {
			current.terminate(); // 看不懂的消息：断开重连，重连后从新的完整视图开始。
			return;
		}
		switch (message.type) {
			case "result": {
				// id 为 null 的回应对应后端读不出编号的请求，CLI 不会发出这种请求。
				if (message.id === null) return;
				const waiter = waiting.get(message.id);
				if (waiter === undefined) return;
				waiting.delete(message.id);
				waiter.resolve(message);
				return;
			}
			case "watch.value":
			case "watch.ops":
				// 只处理当前对话的推送：切换以后，原来那个对话的推送可能还在路上。
				if (message.conversationId !== conversationId) return;
				// 还没有视图时收到的增量来自已经退订的旧订阅（切走又切回来时），丢掉：新的订阅总是先推送 watch.value。
				if (message.type === "watch.ops" && raw === undefined) return;
				raw = message.type === "watch.value" ? message.value : applyImmutable(raw, message.ops);
				update({ view: transcript.merge(raw) });
				fillGaps();
				askAttachedNotes();
				return;
			case "notes.attached": {
				if (message.conversationId !== conversationId) return;
				notePushes++;
				pushedNotes.set(message.entryId, notePushes);
				const next = new Map(state.attachedNotes);
				if (message.notes.length === 0) next.delete(message.entryId);
				else next.set(message.entryId, message.notes);
				update({ attachedNotes: next });
				return;
			}
			case "watch.end":
				// 切换时退订原来的对话也会收到 watch.end，不用管。CLI 只在切换时退订，
				// 所以当前对话的订阅结束一律当作连接出了问题：断开重连。
				if (message.conversationId !== conversationId) return;
				current.terminate();
				return;
		}
	}

	/** 连接关闭：还在等回应的请求一律失败，然后安排重连，或者停在"令牌被拒绝"，或者结束。 */
	function onClose(current: WebSocket): void {
		if (current !== socket) return;
		socket = undefined;
		clearTimeout(heartbeatTimer);
		for (const waiter of waiting.values()) waiter.reject(new Error("连接断开"));
		waiting.clear();
		if (closing) {
			closed.resolve();
			return;
		}
		if (rejected) {
			update({ status: "rejected", error: REJECTED_TEXT });
			return;
		}
		// 这次没有记下原因（比如后端正常关闭了连接）时，沿用上一次的。
		const failure = attemptFailure === undefined ? state.connectFailure : `连不上后端（${url}）：${attemptFailure}`;
		update({ status: everConnected ? "reconnecting" : "connecting", connectFailure: failure });
		retryTimer = setTimeout(connect, reconnectDelay(attempt++));
	}

	/**
	 * 补齐视图里的缺口：一次读一页，读完再找下一个缺口，直到没有缺口。
	 * 读取失败（多半是断线）就停下，下次视图更新时再接着补。读的过程中换了对话，结果丢掉，接着补新对话的缺口。
	 */
	function fillGaps(): void {
		if (filling) return;
		const gap = state.view?.items.find((item) => item.kind === "gap");
		if (gap === undefined) return;
		filling = true;
		const owner = transcript;
		owner.fillGap(gap, BACKGROUND_CONTEXT).then(
			(view) => {
				filling = false;
				if (owner === transcript) update({ view });
				fillGaps();
				askAttachedNotes();
			},
			() => {
				filling = false;
			},
		);
	}

	/**
	 * 按输入顺序逐条发送待发列表，同一时间只有一条在路上，保证对话里的顺序和输入顺序一致。
	 * 断线或后端正在关闭时，这一条保持"未确认"，重连后用同一个 requestId 重发，由后端去重。
	 */
	async function flush(): Promise<void> {
		if (sending) return;
		sending = true;
		try {
			while (state.status === "connected" && !closing) {
				const message = state.pending[0];
				if (message === undefined) return;
				if (message.status === "waiting") {
					update({ pending: [{ ...message, status: "unconfirmed" }, ...state.pending.slice(1)] });
				}
				const { requestId, text } = message;
				let result: Result;
				try {
					result = await request({ type: "submit", conversationId, requestId, text });
				} catch {
					return;
				}
				if (!result.ok && result.error.code === "unavailable") return;
				update({
					pending: state.pending.filter((each) => each.requestId !== requestId),
					error: result.ok ? undefined : `发送失败：${result.error.message}`,
				});
			}
		} finally {
			sending = false;
		}
	}

	/**
	 * 没连上后端时，提示"没有连上后端，无法<action>"。令牌被拒以后不提示：只能退出 CLI 去换令牌，
	 * 失败原因要一直是被拒的说明，告诉用户该怎么做，不能被这类提示盖掉。
	 */
	function notConnected(action: string): void {
		if (!rejected) update({ error: `没有连上后端，无法${action}` });
	}

	/**
	 * 发一个不带参数的请求。没连上、断线或后端回错时设置 error，返回 undefined。成功时清除 error。
	 * what 是提示里的动作，比如"读取对话列表"。
	 */
	async function read<T extends "list" | "models" | "usage" | "tasks" | "mcp">(
		type: T,
		what: string,
	): Promise<ResultValue[T] | undefined> {
		if (state.status !== "connected") {
			notConnected(what);
			return undefined;
		}
		let result: Result;
		try {
			result = await request({ type });
		} catch {
			update({ error: type === "mcp" ? "连接断开，未能确认 MCP 重载是否生效" : `${what}失败：连接断开` });
			return undefined;
		}
		if (!result.ok) {
			update({ error: `${what}失败：${result.error.message}` });
			return undefined;
		}
		update({ error: undefined });
		return result.value as ResultValue[T];
	}

	/**
	 * 能不能换看别的对话：要连着后端、没有消息等着确认、没有别的切换正在进行。不能时设置 error，返回 false。
	 * 反过来，切换期间 send() 不收消息。两个方向都挡住，切换时待发列表一定是空的，消息不会发到切换前后的另一个对话。
	 */
	function canChange(action: string): boolean {
		if (state.status !== "connected") {
			notConnected(action);
			return false;
		}
		if (state.pending.length > 0) {
			update({ error: "还有消息没确认送达，稍后再试" });
			return false;
		}
		if (switching) {
			update({ error: SWITCHING_TEXT });
			return false;
		}
		return true;
	}

	/**
	 * 改看 target：先清空本地视图，再退订原来的对话、订阅 target。
	 * 退订的结果不用管：原来的订阅已经结束也没关系，它的 watch.end 会被忽略。订阅失败时断开重连，重连后接着订阅 target。
	 */
	async function watchInstead(target: number): Promise<void> {
		const previous = conversationId;
		showConversation(target);
		request({ type: "unwatch", conversationId: previous }).catch(() => {});
		let result: Result;
		try {
			result = await request({ type: "watch", conversationId: target });
		} catch {
			return; // 连接已断开：重连后订阅 target。
		}
		if (!result.ok) {
			update({ error: `订阅对话失败：${result.error.message}` });
			socket?.terminate();
			return;
		}
		update({ error: undefined });
		remember();
	}

	connect();

	return {
		get state() {
			return state;
		},
		send(text) {
			if (text === "" || closing) return false;
			// 令牌被拒以后，消息永远发不出去：不收，失败原因仍是被拒的说明。
			if (rejected) return false;
			// 新建或切换对话期间不收：当前对话马上要变，这时收下的消息可能发到另一个对话（DECISIONS 2026-12-08）。
			if (switching) {
				update({ error: SWITCHING_TEXT });
				return false;
			}
			if (Buffer.byteLength(JSON.stringify(text)) > MAX_TEXT_BYTES) {
				update({ error: TOO_LONG_TEXT });
				return false;
			}
			update({ pending: [...state.pending, { requestId: randomUUID(), text, status: "waiting" }] });
			void flush();
			return true;
		},
		async abort() {
			if (state.status !== "connected") {
				notConnected("中止");
				return;
			}
			let result: Result;
			try {
				result = await request({ type: "abort", conversationId });
			} catch {
				update({ error: "中止失败：连接断开" });
				return;
			}
			update({ error: result.ok ? undefined : `中止失败：${result.error.message}` });
		},
		async list() {
			return (await read("list", "读取对话列表"))?.items;
		},
		async create() {
			if (!canChange("新建对话")) return;
			switching = true;
			try {
				let result: Result;
				try {
					result = await request({ type: "create", modelFrom: conversationId });
				} catch {
					// 请求可能已经到了后端：不重发，免得建出两个。
					update({ error: "不确定是否已经新建，用 /list 看看" });
					return;
				}
				if (!result.ok) {
					update({ error: `新建对话失败：${result.error.message}` });
					return;
				}
				await watchInstead((result.value as ResultValue["create"]).conversationId);
			} finally {
				switching = false;
			}
		},
		async switchTo(target) {
			if (target === conversationId || !canChange("切换对话")) return;
			switching = true;
			try {
				// 先确认目标存在：读一条条目，没有这个对话时回 not_found。对话不会被删除，确认过就不会在退订了原来的对话以后才发现订阅不了。
				let check: Result;
				try {
					check = await request({ type: "entries", conversationId: target, query: {}, limit: 1 });
				} catch {
					update({ error: "切换对话失败：连接断开" });
					return;
				}
				if (!check.ok) {
					const reason =
						check.error.code === "not_found" ? `没有对话 #${target}` : `切换对话失败：${check.error.message}`;
					update({ error: reason });
					return;
				}
				await watchInstead(target);
			} finally {
				switching = false;
			}
		},
		models() {
			return read("models", "读取模型列表");
		},
		async setModel(model) {
			// 有消息还没确认送达时也可以换：换模型不改变消息发给哪个对话。
			if (state.status !== "connected") {
				notConnected("切换模型");
				return;
			}
			// 新建或切换对话正在进行时不换：当前对话马上要变，这时换的是要离开的那个对话。
			if (switching) {
				update({ error: SWITCHING_TEXT });
				return;
			}
			let result: Result;
			try {
				result = await request({ type: "setModel", conversationId, model });
			} catch {
				// 请求可能已经到了后端：重连后状态栏显示的就是实际的模型。
				update({ error: "切换模型失败：连接断开，不确定是否已经切换，重连后看状态栏" });
				return;
			}
			if (result.ok) update({ error: undefined });
			// 没有这个模型（或对话）时，后端的说明已经够清楚，比如"没有模型 deepseek/x"。
			else if (result.error.code === "not_found") update({ error: result.error.message });
			else update({ error: `切换模型失败：${result.error.message}` });
		},
		/** 只发全局选择，不带当前对话。断线时不能确定请求是否生效，不自动重发。 */
		async setDreamModel(model) {
			if (state.status !== "connected") {
				notConnected("设置整理模型");
				return false;
			}
			let result: Result;
			try {
				result = await request({ type: "setDreamModel", model });
			} catch {
				update({ error: "设置整理模型失败：连接断开，不确定是否已经保存，用 /model dream 查看" });
				return false;
			}
			update({ error: result.ok ? undefined : `设置整理模型失败：${result.error.message}` });
			return result.ok;
		},
		async resolveProvider(baseUrl, signal) {
			if (state.status !== "connected") {
				notConnected("添加厂商");
				return undefined;
			}
			let result: Result;
			try {
				result = await request({ type: "resolveProvider", baseUrl });
			} catch {
				if (!signal?.aborted) update({ error: "识别接口地址失败：连接断开" });
				return undefined;
			}
			// 添加框已经关掉（按了 Esc）：结果不管，失败原因也不动。
			if (signal?.aborted) return undefined;
			if (!result.ok) {
				// 认不出地址时（不是网址、对应多个内置厂商等），后端的说明已经够清楚。
				const { code, message } = result.error;
				update({ error: code === "bad_request" ? message : `识别接口地址失败：${message}` });
				return undefined;
			}
			update({ error: undefined });
			return result.value as ResultValue["resolveProvider"];
		},
		async addProvider(entry) {
			if (state.status !== "connected") {
				notConnected("添加厂商");
				return undefined;
			}
			let result: Result;
			try {
				result = await request({ type: "addProvider", ...entry });
			} catch {
				// 请求可能已经到了后端，文件可能已经写好：不重发，让用户看模型列表。
				update({ error: "添加厂商失败：连接断开，不确定是否已经保存，用 /model 看看" });
				return undefined;
			}
			if (!result.ok) {
				update({ error: `添加厂商失败：${result.error.message}` });
				return undefined;
			}
			update({ error: undefined });
			return result.value as ResultValue["addProvider"];
		},
		async usage() {
			return read("usage", "读取用量");
		},
		async tasks() {
			return read("tasks", "读取任务");
		},
		/** 触发一次后端重载并取得本次结果。 */
		async mcp() {
			return read("mcp", "重载 MCP 服务");
		},
		close() {
			if (!closing) {
				closing = true;
				clearTimeout(retryTimer);
				update({ pending: [] });
				if (socket === undefined) closed.resolve();
				else socket.close();
			}
			return closed.promise;
		},
	};
}
