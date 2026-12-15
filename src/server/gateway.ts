// WebSocket 网关：握手检查、心跳、连接状态、分发请求、推送。
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, STATUS_CODES } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { inspect } from "node:util";
import type { Harness } from "@earendil-works/pi-durable";
import { WebSocket, WebSocketServer } from "ws";
import { MAX_MESSAGE_BYTES, parseRequest, type ServerMessage } from "../protocol/messages.ts";
import { errorResult, type HandlerContext, handleRequest, type Peer } from "./handlers.ts";
import type { Memory } from "./memory/memory.ts";
import type { ModelConfig } from "./model-config.ts";
import { StartupError } from "./startup-error.ts";

/** 只监听本机。 */
const HOST = "127.0.0.1";
/** 心跳：每隔这么久检查一遍所有连接。 */
const HEARTBEAT_MS = 30_000;
/**
 * 关闭时，等正在进行的工作做完、连接正常关闭的最长时间。客户端不读数据时（比如那台电脑睡眠了），
 * 发给它的推送一直交不出去，所以到时强行断开剩下的连接。
 */
const CLOSE_WAIT_MS = 5000;

export type GatewayOptions = {
	readonly harness: Harness;
	/** 模型配置：列出模型、换模型时先重新读取。 */
	readonly models: ModelConfig;
	readonly mcp: HandlerContext["mcp"];
	/** 笔记：取附上记录的请求，以及有新的附上记录时推送给正在看这个对话的连接。 */
	readonly memory: Memory;
	/** 后端装上的整理任务的定义，交给处理函数：启用记忆整理时用它建任务。 */
	readonly dreaming: HandlerContext["dreaming"];
	readonly token: string;
	/** 传 0 时由系统分配。 */
	readonly port: number;
	readonly log: (line: string) => void;
	/** Harness 的时钟，交给处理函数（tasks 的回应带上它）。 */
	readonly now: () => number;
};

/** 正在运行的网关。关闭分两步，中间由调用方关闭 Harness。 */
export type Gateway = {
	/** 实际监听的端口。 */
	readonly port: number;
	/** 关闭的第一步：停止接受新连接，之后收到的请求回 unavailable。 */
	stopAccepting(): void;
	/**
	 * 关闭的最后一步：等正在处理的请求回完、watch.end 推送完，再用 1001 关闭所有连接；最多等 5 秒，到时强行断开剩下的连接。
	 * 最后断开还没发完 HTTP 请求的连接，等 HTTP 服务关闭。
	 */
	closeConnections(): Promise<void>;
};

/** 一个已经建立的连接。 */
type Connection = Peer & {
	/** 连接序号，日志里用来区分连接。 */
	readonly number: number;
	readonly socket: WebSocket;
	/** 心跳：上一次 ping 之后有没有收到 pong。 */
	alive: boolean;
};

/** 在 127.0.0.1 上开始监听。端口被占用时报 StartupError。 */
export async function startGateway(options: GatewayOptions): Promise<Gateway> {
	const { harness, models, mcp, memory, dreaming, token, log, now } = options;
	let closing = false;
	let serverClosed: Promise<void> = Promise.resolve();
	let nextNumber = 1;
	const connections = new Set<Connection>();
	/** 正在进行的工作：处理中的请求，以及等着推送 watch.end 的 watch。关闭时等它们做完。 */
	const inflight = new Set<Promise<void>>();
	const context: HandlerContext = { harness, now, models, mcp, memory, dreaming, log, closing: () => closing };

	/** 登记一件正在进行的工作。工作本身不应抛错，万一抛了只记日志。 */
	const track = (work: Promise<void>): void => {
		const tracked: Promise<void> = work
			.catch((error: unknown) => log(`内部错误：${inspect(error)}`))
			.finally(() => inflight.delete(tracked));
		inflight.add(tracked);
	};

	/** 处理收到的一帧：解析校验后交给处理函数。一条坏消息不影响这个连接上的其他请求。 */
	const dispatch = (connection: Connection, text: string): Promise<void> => {
		const parsed = parseRequest(text);
		if (!parsed.ok) return connection.send(errorResult(parsed.id, "bad_request", parsed.message));
		if (closing) return connection.send(errorResult(parsed.request.id, "unavailable", "后端正在关闭"));
		return handleRequest(context, connection, parsed.request);
	};

	/** 接受一个通过了握手检查的连接。 */
	const accept = (socket: WebSocket): void => {
		const connection: Connection = {
			number: nextNumber++,
			socket,
			alive: true,
			watches: new Map(),
			track,
			send: (message) => send(socket, message),
		};
		connections.add(connection);
		log(`连接 #${connection.number} 已建立`);
		socket.on("pong", () => {
			connection.alive = true;
		});
		socket.on("message", (data) => track(dispatch(connection, data.toString())));
		socket.on("error", (error) => log(`连接 #${connection.number} 出错：${error.message}`));
		socket.on("close", (code) => {
			connections.delete(connection);
			// 连接断开时，停掉它的所有 watch。
			for (const slot of connection.watches.values()) {
				track(
					slot.then(async (handle) => {
						await handle?.stop();
					}),
				);
			}
			connection.watches.clear();
			log(`连接 #${connection.number} 已断开（${code}）`);
		});
	};

	// 客户端发来的单条消息超过上限时，ws 断开这个连接（关闭码 1009）。
	const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
	const server = createServer((_request, response) => {
		// 这里只提供 WebSocket，普通 HTTP 请求一律回 426。
		response.writeHead(426, { Connection: "close", Upgrade: "websocket" }).end();
	});
	server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
		const status = closing ? 503 : checkHandshake(request, token);
		if (status !== undefined) {
			rejectUpgrade(socket, status);
			return;
		}
		wss.handleUpgrade(request, socket, head, accept);
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port, HOST, () => {
			server.off("error", reject);
			resolve();
		});
	}).catch((error: unknown) => {
		if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
			throw new StartupError(`端口 ${options.port} 已被占用`);
		}
		throw error;
	});
	server.on("error", (error) => log(`网络出错：${inspect(error)}`));

	// 附上记录变了：推送给正在看这个对话的每个连接（阶段文档 B-5 的 6.7）。
	const stopNotes = memory.onAttached((event) => {
		for (const connection of connections) {
			if (!connection.watches.has(event.conversationId)) continue;
			track(connection.send({ type: "notes.attached", ...event, notes: [...event.notes] }));
		}
	});

	const heartbeat = setInterval(() => {
		for (const connection of connections) {
			// 上一轮的 ping 没有等到 pong：断开。ws 客户端收到 ping 会自动回 pong。
			if (!connection.alive) {
				connection.socket.terminate();
				continue;
			}
			connection.alive = false;
			connection.socket.ping();
		}
	}, HEARTBEAT_MS);

	/** 停止接受新连接（可以重复调用）；之后收到的请求回 unavailable。 */
	const stopAccepting = (): void => {
		if (closing) return;
		closing = true;
		clearInterval(heartbeat);
		stopNotes();
		serverClosed = new Promise((resolve) => server.close(() => resolve()));
	};

	return {
		port: (server.address() as AddressInfo).port,
		stopAccepting,
		async closeConnections() {
			stopAccepting();
			// 到时强行断开剩下的连接：挂起的发送随之结束，下面的等待也就都能完成。
			const deadline = setTimeout(() => {
				for (const connection of connections) connection.socket.terminate();
			}, CLOSE_WAIT_MS);
			try {
				// 等处理中的请求回完；Harness 关闭后所有 watch 都已结束，这里也等它们的 watch.end 推送完。
				while (inflight.size > 0) await Promise.all(inflight);
				const closed = [...connections].map((connection) => {
					return new Promise<void>((resolve) => connection.socket.once("close", () => resolve()));
				});
				for (const connection of connections) connection.socket.close(1001);
				await Promise.all(closed);
			} finally {
				clearTimeout(deadline);
			}
			// server.close() 不断开正在发请求的连接：只发了半截请求头的，要等 Node 的请求头超时（默认 60 秒）。
			// 这里直接断开它们。升级成 WebSocket 的连接已经不归 HTTP 服务管，不受影响（上面已经关完）。
			server.closeAllConnections();
			await serverClosed;
		},
	};
}

/** 发出一条消息，等它交给网络后返回；连接已经断开时直接返回。从不抛错，连接出了问题由 close 事件统一处理。 */
function send(socket: WebSocket, message: ServerMessage): Promise<void> {
	if (socket.readyState !== WebSocket.OPEN) return Promise.resolve();
	return new Promise((resolve) => socket.send(JSON.stringify(message), () => resolve()));
}

/** 按顺序检查握手请求：带 Origin（浏览器里的网页发起的）回 403，令牌缺失或不对回 401，通过时返回 undefined。 */
function checkHandshake(request: IncomingMessage, token: string): 401 | 403 | undefined {
	if (request.headers.origin !== undefined) return 403;
	const header = request.headers.authorization;
	if (header === undefined || !header.startsWith("Bearer ")) return 401;
	return sameToken(header.slice("Bearer ".length), token) ? undefined : 401;
}

/** 用 timingSafeEqual 比较令牌，避免从比较耗时猜出令牌；长度不同直接判为不对。 */
function sameToken(given: string, expected: string): boolean {
	const a = Buffer.from(given);
	const b = Buffer.from(expected);
	return a.length === b.length && timingSafeEqual(a, b);
}

/** 拒绝一次握手：回一个只有状态行的 HTTP 响应，发完后关闭连接。写法同 ws 自己拒绝握手时的做法。 */
function rejectUpgrade(socket: Duplex, status: number): void {
	socket.on("error", () => socket.destroy());
	socket.once("finish", () => socket.destroy());
	socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}
