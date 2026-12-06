// CLI 和后端之间的连接与同步（阶段 A-1 文档第 8.2、8.3 节），不依赖界面。
// 负责握手、请求和回应配对、心跳超时、断线重连、按输入顺序发送消息，并用 ConversationTranscript 维护要显示的对话内容。
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { applyImmutable } from "@earendil-works/chord/delta";
import { ConversationTranscript, type ConversationView, type TranscriptView } from "@earendil-works/pi-durable";
import { type ClientOptions, WebSocket } from "ws";
import {
	MAX_MESSAGE_BYTES,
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
const REJECTED_TEXT = "令牌被拒绝：删掉 cli/config.json 里的 token，再重新打开 tga cli";
/**
 * 一条消息的文字最多多少字节，按 JSON 转义后的 UTF-8 算（比如换行要写成两个字节的 \n）。整条 submit 请求超过
 * 后端的上限时，后端会断开连接，重连后重发又被断开，所以发送前检查；这里给请求的其余字段留出 1 KiB。
 */
export const MAX_TEXT_BYTES = MAX_MESSAGE_BYTES - 1024;
const TOO_LONG_TEXT = "消息太长，没有发送：一条消息最多约 1 MB（大约 35 万个汉字）";

/** 第 attempt 次重连（从 0 数）之前等多久：1、2、4、8、16 秒，之后一直是 30 秒。 */
export function reconnectDelay(attempt: number): number {
	return Math.min(1000 * 2 ** attempt, MAX_RECONNECT_DELAY_MS);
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
	/** 要显示的对话内容；还没收到过后端的视图时为 undefined。断线期间保留断线前的内容。 */
	readonly view: TranscriptView | undefined;
	/** 待发列表，按输入顺序。 */
	readonly pending: readonly PendingMessage[];
	/** 最近一次失败的原因；之后再有请求成功时清除。 */
	readonly error: string | undefined;
};

export type ConnectionOptions = {
	/** 后端地址，ws:// 或 wss:// 开头。 */
	readonly url: string;
	readonly token: string;
	readonly conversationId: number;
	/** 状态每次变化时调用。 */
	readonly onChange?: (state: ConnectionState) => void;
};

export type Connection = {
	readonly state: ConnectionState;
	/**
	 * 把一条消息加进待发列表：已连接时立即发出，否则连上后按输入顺序发出。返回是否加进去了：
	 * 空字符串和正在关闭时不加；太长的消息也不加，并设置 error。
	 */
	send(text: string): boolean;
	/** 中止对话当前的工作。没连上或失败时设置 error。 */
	abort(): Promise<void>;
	/** 断开并停止重连，丢弃待发列表。连接关闭后完成。 */
	close(): Promise<void>;
};

/** 连接后端并开始同步。断线后自动重连，直到调用 close() 或令牌被拒绝。地址写错时直接抛出异常。 */
export function openConnection(options: ConnectionOptions): Connection {
	const { url, token, conversationId } = options;
	let state: ConnectionState = { status: "connecting", view: undefined, pending: [], error: undefined };
	/** 当前的连接；关闭后为 undefined，直到下一次重连。 */
	let socket: WebSocket | undefined;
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

	const transcript = new ConversationTranscript(async (query, limit) => {
		const result = await request({ type: "entries", conversationId, query, limit });
		if (!result.ok) throw new Error(result.error.message);
		return result.value as ResultValue["entries"];
	});

	/** 更新状态并通知界面。 */
	function update(patch: Partial<ConnectionState>): void {
		state = { ...state, ...patch };
		options.onChange?.(state);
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
		// 握手卡住也算断线，所以从发起连接就开始计时。
		resetHeartbeat(current);
		current.on("unexpected-response", (_request, response) => {
			// 401、403 说明令牌不对，重试也没用；其他状态码（比如后端正在关闭时的 503）照常重连。
			if (response.statusCode === 401 || response.statusCode === 403) rejected = true;
			current.terminate();
		});
		current.on("open", () => void subscribe(current));
		current.on("ping", () => {
			if (current === socket) resetHeartbeat(current);
		});
		current.on("message", (data) => receive(current, data.toString()));
		// 出错之后一定有 close 事件，统一在那里处理；这里只是避免没人监听的 error 让进程崩溃。
		current.on("error", () => {});
		current.on("close", () => onClose(current));
	}

	/** 重新开始心跳计时：到时还没收到 ping，就断开连接，走重连流程。 */
	function resetHeartbeat(current: WebSocket): void {
		clearTimeout(heartbeatTimer);
		heartbeatTimer = setTimeout(() => current.terminate(), HEARTBEAT_TIMEOUT_MS);
	}

	/** 握手成功后订阅对话，从本地已有内容之后开始；成功后开始发送待发列表，失败就断开重连。 */
	async function subscribe(current: WebSocket): Promise<void> {
		resetHeartbeat(current);
		let result: Result;
		try {
			result = await request({ type: "watch", conversationId, from: transcript.resume?.from });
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
		update({ status: "connected", error: undefined });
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
				if (message.conversationId !== conversationId) return;
				raw = message.type === "watch.value" ? message.value : applyImmutable(raw, message.ops);
				update({ view: transcript.merge(raw) });
				fillGaps();
				return;
			case "watch.end":
				// A-1 的 CLI 不发 unwatch，所以订阅结束一律当作连接出了问题：断开重连。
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
		update({ status: everConnected ? "reconnecting" : "connecting" });
		retryTimer = setTimeout(connect, reconnectDelay(attempt++));
	}

	/**
	 * 补齐视图里的缺口：一次读一页，读完再找下一个缺口，直到没有缺口。
	 * 读取失败（多半是断线）就停下，下次视图更新时再接着补。
	 */
	function fillGaps(): void {
		if (filling) return;
		const gap = state.view?.items.find((item) => item.kind === "gap");
		if (gap === undefined) return;
		filling = true;
		transcript.fillGap(gap, BACKGROUND_CONTEXT).then(
			(view) => {
				filling = false;
				update({ view });
				fillGaps();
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

	connect();

	return {
		get state() {
			return state;
		},
		send(text) {
			if (text === "" || closing) return false;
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
				update({ error: "没有连上后端，无法中止" });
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
