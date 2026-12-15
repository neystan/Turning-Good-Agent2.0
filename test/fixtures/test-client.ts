// 协议测试用的 WebSocket 客户端：按请求编号配对回应，用 applyImmutable 维护每个对话的本地视图。
import { applyImmutable } from "@earendil-works/chord/delta";
import type { ConversationView } from "@earendil-works/pi-durable";
import { type ClientOptions, WebSocket } from "ws";
import type { RequestBody, Result, ServerMessage } from "../../src/protocol/messages.ts";

export type TestClient = {
	readonly socket: WebSocket;
	/** 收到的所有消息，按到达顺序。 */
	readonly messages: ServerMessage[];
	/** 每个对话的本地视图：收到 watch.value 时保存，收到 watch.ops 时用 applyImmutable 更新。 */
	readonly views: Map<number, ConversationView>;
	/** 连接关闭时得到关闭码。 */
	readonly closed: Promise<number>;
	/** 自动编号发出一个请求，等到同一编号的回应。 */
	request(body: RequestBody): Promise<Result>;
	/** 原样发出一帧文字。 */
	sendRaw(text: string): void;
	/** 先检查一次，之后每收到一条消息再检查一次，直到 check 返回的不是 undefined。超时报错。 */
	waitFor<T>(check: () => T | undefined, timeoutMs?: number): Promise<T>;
	/** 主动关闭连接，等它关闭。 */
	close(): Promise<void>;
};

/** 用令牌连接本机的后端。 */
export function connect(port: number, token: string, options: ClientOptions = {}): Promise<TestClient> {
	const socket = new WebSocket(`ws://127.0.0.1:${port}`, {
		...options,
		headers: { Authorization: `Bearer ${token}`, ...options.headers },
	});
	const messages: ServerMessage[] = [];
	const views = new Map<number, ConversationView>();
	const checks = new Set<() => void>();
	let nextId = 1;

	socket.on("message", (data) => {
		const message = JSON.parse(data.toString()) as ServerMessage;
		messages.push(message);
		if (message.type === "watch.value") views.set(message.conversationId, message.value);
		if (message.type === "watch.ops") {
			views.set(message.conversationId, applyImmutable(views.get(message.conversationId), message.ops));
		}
		for (const check of [...checks]) check();
	});
	const closed = new Promise<number>((resolve) => {
		socket.on("close", (code) => {
			resolve(code);
			for (const check of [...checks]) check();
		});
	});

	const waitFor = <T>(check: () => T | undefined, timeoutMs = 10_000): Promise<T> =>
		new Promise((resolve, reject) => {
			const run = () => {
				let value: T | undefined;
				try {
					value = check();
				} catch (error) {
					finish();
					reject(error);
					return;
				}
				if (value === undefined) return;
				finish();
				resolve(value);
			};
			const timer = setTimeout(() => {
				finish();
				reject(new Error(`等了 ${timeoutMs} 毫秒，条件仍未满足`));
			}, timeoutMs);
			const finish = () => {
				clearTimeout(timer);
				checks.delete(run);
			};
			checks.add(run);
			run();
		});

	const client: TestClient = {
		socket,
		messages,
		views,
		closed,
		request(body) {
			const id = String(nextId++);
			socket.send(JSON.stringify({ ...body, id }));
			return waitFor(() => messages.find((m): m is Result => m.type === "result" && m.id === id));
		},
		sendRaw(text) {
			socket.send(text);
		},
		waitFor,
		async close() {
			socket.close();
			await closed;
		},
	};
	return new Promise((resolve, reject) => {
		socket.once("open", () => resolve(client));
		// 连上之前的错误让连接失败；连上之后的错误（比如被服务端断开）后面跟着 close 事件，这里不用处理。
		socket.on("error", reject);
	});
}

/** 尝试握手，返回服务端的回应状态：101 表示升级成功，其他是 HTTP 状态码。 */
export function handshakeStatus(port: number, headers: Record<string, string>): Promise<number> {
	return new Promise((resolve, reject) => {
		const socket = new WebSocket(`ws://127.0.0.1:${port}`, { headers });
		socket.on("open", () => {
			resolve(101);
			socket.close();
		});
		socket.on("unexpected-response", (request, response) => {
			resolve(response.statusCode ?? 0);
			request.destroy();
		});
		// 握手被拒后 ws 可能还会报错（比如连接被关掉），那时结果已经定了，reject 不起作用。
		socket.on("error", reject);
	});
}

/**
 * 经网关新建一个 worker（没有归属的对话，模型照 #1 的），返回它的编号。#1 是 Router，只有工具 worker（阶段文档 C-1）；
 * 要直接和 TGA 对话、用它的工具的测试，在 worker 里进行。
 */
export async function createWorker(client: TestClient): Promise<number> {
	const result = await client.request({ type: "create", modelFrom: 1 });
	if (!result.ok) throw new Error(`新建对话失败：${result.error.code} ${result.error.message}`);
	return (result.value as { conversationId: number }).conversationId;
}
