import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearTimeout as realClearTimeout, setTimeout as realSetTimeout } from "node:timers";
import { setTimeout as realSleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationView, Cursor, EntryRecord, Page } from "@earendil-works/pi-durable";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import {
	type Connection,
	type ConnectionOptions,
	type ConnectionState,
	type ConnectionStatus,
	MAX_TEXT_BYTES,
	openConnection,
	reconnectDelay,
} from "../src/cli/connection.ts";
import type { ErrorCode, ModelRef, Request } from "../src/protocol/messages.ts";
import { type Server, startServer } from "../src/server/serve.ts";
import { type ChildServerOptions, killChild, spawnServer } from "./fixtures/child-server.ts";
import { fauxModels } from "./fixtures/faux-models.ts";
import { startTcpProxy } from "./fixtures/tcp-proxy.ts";
import { connect, type TestClient } from "./fixtures/test-client.ts";
import { startFileServer, startTestServer } from "./fixtures/test-server.ts";
import { answers, flatten, isIdle, liveText, userTexts } from "./fixtures/view.ts";

// 虚构的令牌。
const TOKEN = "test-token-connection";
/** 要慢慢生成的回答：按每秒 50 个 token 吐字，大约要 3 秒。 */
const SLOW_ANSWER = "这是一段要慢慢生成的回答。".repeat(48);

type Probe = {
	readonly connection: Connection;
	/** 状态的每一次变化，按顺序。 */
	readonly history: ConnectionState[];
	/** 先检查一次当前状态，之后每次状态变化再检查，直到 check 返回的不是 undefined。超时报错。 */
	waitFor<T>(check: (state: ConnectionState) => T | undefined, timeoutMs?: number): Promise<T>;
};

/** 打开一个连接，记下状态的每一次变化，测试结束时关闭。只能在测试函数里调用。 */
function openProbe(options: Omit<ConnectionOptions, "onChange">): Probe {
	const history: ConnectionState[] = [];
	const checks = new Set<() => void>();
	const connection = openConnection({
		...options,
		onChange(state) {
			history.push(state);
			for (const check of [...checks]) check();
		},
	});
	onTestFinished(() => connection.close());

	const waitFor = <T>(check: (state: ConnectionState) => T | undefined, timeoutMs = 15_000): Promise<T> =>
		new Promise((resolve, reject) => {
			// 用 node:timers 的计时器：心跳测试会把全局的 setTimeout 换成假的。
			const timer = realSetTimeout(() => {
				checks.delete(run);
				reject(new Error(`等了 ${timeoutMs} 毫秒，条件仍未满足`));
			}, timeoutMs);
			const run = () => {
				let value: T | undefined;
				try {
					value = check(connection.state);
				} catch (error) {
					value = undefined;
					realClearTimeout(timer);
					checks.delete(run);
					reject(error);
					return;
				}
				if (value === undefined) return;
				realClearTimeout(timer);
				checks.delete(run);
				resolve(value);
			};
			checks.add(run);
			run();
		});
	return { connection, history, waitFor };
}

/** 连接状态是 status 时满足。 */
function statusIs(status: ConnectionStatus) {
	return (state: ConnectionState) => (state.status === status ? true : undefined);
}

/** 正在生成的回答已经出来一部分时满足。 */
function streaming(state: ConnectionState) {
	return liveText(flatten(state.view)) !== "" ? true : undefined;
}

/** 待发列表为空、对话空闲，并且最后一条回答是完整的 text 时满足，返回展开后的视图。 */
function finishedWith(text: string) {
	return (state: ConnectionState): ConversationView | undefined => {
		const view = flatten(state.view);
		const last = answers(view).at(-1);
		const done = state.pending.length === 0 && isIdle(view) && last?.text === text && last.stopReason === "stop";
		return done ? view : undefined;
	};
}

/** 本机地址。 */
function urlOf(port: number): string {
	return `ws://127.0.0.1:${port}`;
}

/** 新建临时数据目录，测试结束时删除。要在启动后端之前调用，这样删除排在关闭后端之后。 */
async function tempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "tga-connection-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
	return dir;
}

/** 在本进程里启动后端，假模型依次给出 answerTexts，测试结束时关闭。 */
async function startInProcess(
	dataDir: string,
	port: number,
	answerTexts: string[],
	tokensPerSecond?: number,
): Promise<Server> {
	const setup = fauxModels({ tokensPerSecond });
	setup.faux.setResponses(answerTexts.map((text) => fauxAssistantMessage(text)));
	const server = await startServer({ dataDir, port, models: setup });
	onTestFinished(() => server.close());
	return server;
}

/** 在子进程里启动后端，测试结束时强行结束。 */
async function spawnChild(dataDir: string, options: ChildServerOptions) {
	const spawned = await spawnServer(dataDir, options);
	onTestFinished(() => killChild(spawned.child));
	if (spawned.port === undefined) throw new Error(`后端没能启动：${spawned.stderr}`);
	return { child: spawned.child, port: spawned.port };
}

/** 找一个现在没人用的端口。 */
async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
}

/** 用测试客户端分页读出根对话的全部条目，按顺序。 */
async function allEntries(client: TestClient): Promise<EntryRecord[]> {
	const items: EntryRecord[] = [];
	let cursor: Cursor | undefined;
	do {
		const query = { order: "ascending" } as const;
		const result = await client.request({ type: "entries", conversationId: 1, query, limit: 200, cursor });
		if (!result.ok) throw new Error(result.error.message);
		const page = result.value as Page<EntryRecord, Cursor>;
		items.push(...page.items);
		cursor = page.next;
	} while (cursor !== undefined);
	return items;
}

type FakeReply = { ok: true; value: unknown } | { ok: false; error: { code: ErrorCode; message: string } };

type SubmitRequest = Extract<Request, { type: "submit" }>;

/** requests 里的提交请求，按后端收到的顺序。 */
function submits(requests: readonly Request[]): SubmitRequest[] {
	return requests.filter((request): request is SubmitRequest => request.type === "submit");
}

/**
 * 简易后端：接受任何令牌，按 reply 回应每个请求，从不主动 ping，也不主动推送视图。用来单独测试心跳和出错的情况。
 * reply 可以返回 Promise，用来推迟某个回应。sockets 是它接受的连接，按顺序。测试结束时断开所有连接并关闭。
 */
async function startFakeBackend(
	reply: (request: Request) => FakeReply | Promise<FakeReply> = () => ({ ok: true, value: null }),
) {
	const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
	await once(server, "listening");
	const sockets: WebSocket[] = [];
	server.on("connection", (socket) => {
		sockets.push(socket);
		socket.on("message", (data) => {
			const request = JSON.parse(data.toString()) as Request;
			void Promise.resolve(reply(request)).then((result) => {
				if (socket.readyState === socket.OPEN) {
					socket.send(JSON.stringify({ type: "result", id: request.id, ...result }));
				}
			});
		});
	});
	onTestFinished(
		() =>
			new Promise<void>((resolve) => {
				for (const socket of sockets) socket.terminate();
				server.close(() => resolve());
			}),
	);
	return { url: urlOf((server.address() as AddressInfo).port), sockets };
}

describe("重连间隔", () => {
	it("依次为 1、2、4、8、16、30 秒，之后一直是 30 秒", () => {
		const attempts = [0, 1, 2, 3, 4, 5, 6, 7, 100];
		expect(attempts.map((attempt) => reconnectDelay(attempt))).toEqual([
			1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000, 30000,
		]);
	});
});

describe("连接", () => {
	it("后端还没启动时一直重试，消息等待发送，写明连不上的原因；后端启动后自动连上、清除原因，消息发出并得到回答", async () => {
		const dataDir = await tempDir();
		// 预先放好令牌文件，后端启动时沿用它。
		await writeFile(join(dataDir, "token"), TOKEN);
		const port = await freePort();
		const probe = openProbe({ url: urlOf(port), token: TOKEN, conversationId: 1 });
		probe.connection.send("你好");
		expect(probe.connection.state.pending).toMatchObject([{ text: "你好", status: "waiting" }]);

		// 第 1 秒的那次重试也连不上。
		await realSleep(1500);
		expect(probe.connection.state.status).toBe("connecting");
		expect(probe.connection.state.pending).toMatchObject([{ text: "你好", status: "waiting" }]);
		expect(probe.connection.state.connectFailure).toBe(`连不上后端（${urlOf(port)}）：连接被拒绝（ECONNREFUSED）`);
		// 没连上不算请求失败，error 留给操作的提示。
		expect(probe.connection.state.error).toBeUndefined();

		await startInProcess(dataDir, port, ["你好，我在"]);
		const view = await probe.waitFor(finishedWith("你好，我在"));
		expect(probe.connection.state.connectFailure).toBeUndefined();
		expect(userTexts(view)).toEqual(["你好"]);
		expect(answers(view)).toEqual([{ text: "你好，我在", stopReason: "stop" }]);
		// 从没连上过，所以中间一直是"连接中"，不是"重连中"。
		expect(probe.history.map((state) => state.status)).not.toContain("reconnecting");
	}, 30_000);

	it("令牌被拒绝：停止重试，提示把配置文件里的 token 换成后端的令牌", async () => {
		const { server } = await startTestServer();
		const proxy = await startTcpProxy(server.port);
		const probe = openProbe({ url: urlOf(proxy.port), token: "test-token-wrong", conversationId: 1 });
		const state = await probe.waitFor((current) => (current.status === "rejected" ? current : undefined));
		expect(state.error).toBe(
			"令牌被拒绝：把配置文件里的 token 换成后端数据目录里 token 文件的内容，再重新打开 tga cli",
		);

		// 等过第一次重连的间隔，确认没有再连。
		await realSleep(1500);
		expect(proxy.connections).toBe(1);
	});

	it("握手收到 401、403 以外的 HTTP 状态：写明后端回了什么，照常重试；之后一次没记下原因的断开，沿用这个原因", async () => {
		// 先回 503（比如后端正在关闭时），之后改成接受连接、马上正常关闭。
		const server = createHttpServer();
		const wss = new WebSocketServer({ noServer: true });
		let mode: "503" | "close" = "503";
		let upgrades = 0;
		server.on("upgrade", (request, socket, head) => {
			upgrades++;
			if (mode === "close") {
				wss.handleUpgrade(request, socket, head, (ws) => ws.close(1000));
				return;
			}
			socket.end("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
		const url = urlOf((server.address() as AddressInfo).port);

		const probe = openProbe({ url, token: TOKEN, conversationId: 1 });
		const failure = await probe.waitFor((state) => state.connectFailure);
		expect(failure).toBe(`连不上后端（${url}）：后端回了 HTTP 503`);
		expect(probe.connection.state.status).toBe("connecting");
		// 不是令牌被拒：1 秒后照常再连一次。这一次连上了又被正常关闭，没有记下原因，失败原因沿用上一次的。
		mode = "close";
		// 等到第三次发起连接：这时 CLI 已经处理完第二次的关闭。
		await until(() => upgrades >= 3);
		expect(probe.connection.state.status).toBe("connecting");
		expect(probe.connection.state.connectFailure).toBe(failure);
	}, 15_000);

	it("令牌被拒绝以后不收新消息，被拒之前排着的照旧留着；其他操作的提示不盖掉被拒的说明", async () => {
		const { server } = await startTestServer();
		const probe = openProbe({ url: urlOf(server.port), token: "test-token-wrong", conversationId: 1 });
		// 还在连接中时输入的，照常进待发列表。
		expect(probe.connection.send("被拒之前输入的")).toBe(true);
		const rejected = await probe.waitFor((state) => (state.status === "rejected" ? state.error : undefined));
		expect(rejected).toBe("令牌被拒绝：把配置文件里的 token 换成后端数据目录里 token 文件的内容，再重新打开 tga cli");

		expect(probe.connection.send("被拒以后输入的")).toBe(false);
		expect(probe.connection.state.pending.map((message) => [message.text, message.status])).toEqual([
			["被拒之前输入的", "waiting"],
		]);
		// 没连上时这些操作都会提示"没有连上后端……"，被拒以后不提示，免得盖掉该怎么做。
		await probe.connection.abort();
		expect(await probe.connection.list()).toBeUndefined();
		expect(await probe.connection.models()).toBeUndefined();
		await probe.connection.create();
		await probe.connection.switchTo(2);
		await probe.connection.setModel({ provider: "faux", modelId: "faux-2" });
		expect(await probe.connection.resolveProvider("https://api.deepseek.com")).toBeUndefined();
		const provider = { baseUrl: "https://api.deepseek.com", apiKey: "test-key-rejected" };
		expect(await probe.connection.addProvider(provider)).toBeUndefined();
		expect(probe.connection.state.error).toBe(rejected);
	});

	it("回答过程中断线：重连后补齐，最终内容和一直连着的客户端一致", async () => {
		const { server, faux, connect: connectDirectly } = await startTestServer({ tokensPerSecond: 50 });
		faux.setResponses([fauxAssistantMessage(SLOW_ANSWER)]);
		const other = await connectDirectly();
		await other.request({ type: "watch", conversationId: 1 });
		const proxy = await startTcpProxy(server.port);
		const probe = openProbe({ url: urlOf(proxy.port), token: server.token, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));

		probe.connection.send("请慢慢回答");
		await probe.waitFor(streaming);
		proxy.drop();
		await probe.waitFor(statusIs("reconnecting"));

		const view = await probe.waitFor(finishedWith(SLOW_ANSWER));
		const otherView = await other.waitFor(() => {
			const current = other.views.get(1);
			return answers(current).length === 1 && isIdle(current) ? current : undefined;
		});
		expect(answers(view)).toEqual([{ text: SLOW_ANSWER, stopReason: "stop" }]);
		expect(view.entries).toEqual(otherView.entries);
		expect(proxy.connections).toBe(2);
	}, 30_000);

	it("断线期间新增超过 100 条条目：重连后出现缺口，并自动补齐", async () => {
		const { server, connect: connectDirectly } = await startTestServer();
		const proxy = await startTcpProxy(server.port);
		const probe = openProbe({ url: urlOf(proxy.port), token: server.token, conversationId: 1 });
		/** 往根对话里直接写一条测试用的条目。 */
		const note = (n: number) =>
			server.root.submit({ type: "write", entry: { kind: "test.note", data: { n } } }, BACKGROUND_CONTEXT);
		const notes = (state: ConnectionState) =>
			flatten(state.view)?.entries.filter((entry) => entry.kind === "test.note") ?? [];

		// 先有一条，CLI 才有"接着哪里往后读"的位置；对话为空时，重连只会拿到最新的一段。
		await note(0);
		await probe.waitFor((state) => (notes(state).length === 1 ? true : undefined));
		proxy.refuse(true);
		proxy.drop();
		await probe.waitFor(statusIs("reconnecting"));
		for (let n = 1; n <= 120; n++) await note(n);
		proxy.refuse(false);

		const view = await probe.waitFor((state) => {
			const gap = state.view?.items.some((item) => item.kind === "gap");
			return state.status === "connected" && !gap && notes(state).length === 121 ? flatten(state.view) : undefined;
		});
		// 重连后先出现过缺口，之后才补齐。
		expect(probe.history.some((state) => state.view?.items.some((item) => item.kind === "gap"))).toBe(true);
		expect(view?.entries.map((entry) => entry.data)).toEqual(Array.from({ length: 121 }, (_, n) => ({ n })));
		expect(view?.entries).toEqual(await allEntries(await connectDirectly()));
	}, 30_000);
});

describe("后端重启", () => {
	it("回答过程中正常关闭后端，再在同一端口重启：自动重连，最终拿到完整的回答", async () => {
		const dataDir = await tempDir();
		const first = await startInProcess(dataDir, 0, [SLOW_ANSWER], 50);
		const probe = openProbe({ url: urlOf(first.port), token: first.token, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));
		probe.connection.send("请慢慢回答");
		await probe.waitFor(streaming);

		await first.close();
		await probe.waitFor(statusIs("reconnecting"));
		const second = await startInProcess(dataDir, first.port, [SLOW_ANSWER]);

		const view = await probe.waitFor(finishedWith(SLOW_ANSWER));
		expect(userTexts(view)).toEqual(["请慢慢回答"]);
		expect(view.entries).toEqual(await allEntries(await connect(second.port, second.token)));
	}, 30_000);

	it("回答过程中强行结束后端进程，再重启：自动重连，最终拿到完整的回答", async () => {
		const dataDir = await tempDir();
		await writeFile(join(dataDir, "token"), TOKEN);
		const first = await spawnChild(dataDir, { answers: [SLOW_ANSWER], tokensPerSecond: 50 });
		const probe = openProbe({ url: urlOf(first.port), token: TOKEN, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));
		probe.connection.send("请慢慢回答");
		await probe.waitFor(streaming);

		await killChild(first.child);
		await probe.waitFor(statusIs("reconnecting"));
		// 中断的模型请求算一次失败，重启后等 pi-durable 的重试间隔（约 2 秒）再重新请求。
		await spawnChild(dataDir, { port: first.port, answers: [SLOW_ANSWER] });

		const view = await probe.waitFor(finishedWith(SLOW_ANSWER), 30_000);
		expect(userTexts(view)).toEqual(["请慢慢回答"]);
		expect(view.entries).toEqual(await allEntries(await connect(first.port, TOKEN)));
	}, 60_000);
});

describe("发送", () => {
	it("消息到了后端、回应没传回时断线：重连后用同一个 requestId 重发，对话里只有一条", async () => {
		const { server, faux, connect: connectDirectly } = await startTestServer();
		faux.setResponses([fauxAssistantMessage("收到")]);
		const other = await connectDirectly();
		await other.request({ type: "watch", conversationId: 1 });
		const proxy = await startTcpProxy(server.port);
		const probe = openProbe({ url: urlOf(proxy.port), token: server.token, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));

		proxy.blockDownstream(true);
		probe.connection.send("这条消息只该出现一次");
		await other.waitFor(() => (userTexts(other.views.get(1)).length === 1 ? true : undefined));
		expect(probe.connection.state.pending).toMatchObject([{ text: "这条消息只该出现一次", status: "unconfirmed" }]);

		proxy.blockDownstream(false);
		proxy.drop();
		const view = await probe.waitFor(finishedWith("收到"));
		expect(userTexts(view)).toEqual(["这条消息只该出现一次"]);
		expect(proxy.connections).toBe(2);
	});

	it("请求没到后端时断线，断线期间又输入两条：重连后先重发未确认的，再按输入顺序发出其余的", async () => {
		const { server, faux, connect: connectDirectly } = await startTestServer();
		faux.setResponses(["答一", "答二", "答三"].map((text) => fauxAssistantMessage(text)));
		const proxy = await startTcpProxy(server.port);
		const probe = openProbe({ url: urlOf(proxy.port), token: server.token, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));

		proxy.blockUpstream(true);
		probe.connection.send("第一条");
		proxy.refuse(true);
		proxy.drop();
		await probe.waitFor(statusIs("reconnecting"));
		probe.connection.send("第二条");
		probe.connection.send("第三条");
		expect(probe.connection.state.pending.map((message) => [message.text, message.status])).toEqual([
			["第一条", "unconfirmed"],
			["第二条", "waiting"],
			["第三条", "waiting"],
		]);
		// 第一条确实没到后端。
		expect(await allEntries(await connectDirectly())).toEqual([]);

		proxy.blockUpstream(false);
		proxy.refuse(false);
		const view = await probe.waitFor((state) => {
			const current = flatten(state.view);
			return state.pending.length === 0 && isIdle(current) && userTexts(current).length === 3 ? current : undefined;
		});
		expect(userTexts(view)).toEqual(["第一条", "第二条", "第三条"]);
	}, 30_000);

	it("太长的消息不进待发列表，提示原因，连接不受影响；正好在上限以内的消息照常发出", async () => {
		// 上下文窗口放大，免得这条约 1 MB 的消息触发压缩。
		const { server, faux } = await startTestServer({ contextWindow: 100_000_000 });
		faux.setResponses([fauxAssistantMessage("收到")]);
		const probe = openProbe({ url: urlOf(server.port), token: server.token, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));

		// 按 JSON 转义后的 UTF-8 字节数算：35 万个汉字不到 1 MiB 个字符，却超过 1 MiB 字节；换行转义后占两个字节。
		for (const text of ["测".repeat(350_000), "\n".repeat(600_000), "a".repeat(MAX_TEXT_BYTES - 1)]) {
			expect(probe.connection.send(text)).toBe(false);
		}
		expect(probe.connection.state.pending).toEqual([]);
		expect(probe.connection.state.error).toContain("消息太长");

		// 加上 JSON 的两个引号正好到上限：能发出去，后端不会断开连接。
		const longest = "a".repeat(MAX_TEXT_BYTES - 2);
		expect(probe.connection.send(longest)).toBe(true);
		await probe.waitFor(finishedWith("收到"));
		expect(userTexts(flatten(probe.connection.state.view))).toEqual([longest]);
		expect(probe.history.some((state) => state.status === "reconnecting")).toBe(false);
	});

	it("关闭连接时后端没有回应：最多等 1 秒左右就断开", async () => {
		const { server } = await startTestServer();
		const proxy = await startTcpProxy(server.port);
		const probe = openProbe({ url: urlOf(proxy.port), token: server.token, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));

		// 后端卡住：关闭帧送不到后端，后端也传不回任何东西。
		proxy.blockUpstream(true);
		proxy.blockDownstream(true);
		const started = performance.now();
		await probe.connection.close();
		expect(performance.now() - started).toBeLessThan(3000);
	});

	it("中止：连着时让回答停下，对话回到空闲；没连上时提示无法中止", async () => {
		const { server, faux } = await startTestServer({ tokensPerSecond: 20 });
		faux.setResponses([fauxAssistantMessage("这个回答很长，会被中途停下。".repeat(40))]);
		const proxy = await startTcpProxy(server.port);
		const probe = openProbe({ url: urlOf(proxy.port), token: server.token, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));
		probe.connection.send("请慢慢回答");
		await probe.waitFor(streaming);

		await probe.connection.abort();
		expect(probe.connection.state.error).toBeUndefined();
		const view = await probe.waitFor((state) => {
			const current = flatten(state.view);
			return isIdle(current) && answers(current).length === 1 ? current : undefined;
		});
		expect(answers(view)[0]?.stopReason).toBe("aborted");

		proxy.refuse(true);
		proxy.drop();
		await probe.waitFor(statusIs("reconnecting"));
		await probe.connection.abort();
		expect(probe.connection.state.error).toBe("没有连上后端，无法中止");
	});
});

describe("出错的情况（简易后端）", () => {
	it("订阅失败：显示原因并按间隔重试，订阅成功后清除", async () => {
		let watches = 0;
		const backend = await startFakeBackend((request) =>
			request.type === "watch" && ++watches === 1
				? { ok: false, error: { code: "unavailable", message: "后端正在关闭" } }
				: { ok: true, value: null },
		);
		const probe = openProbe({ url: backend.url, token: TOKEN, conversationId: 1 });
		await probe.waitFor((state) => (state.error === "订阅对话失败：后端正在关闭" ? true : undefined));
		expect(probe.connection.state.status).toBe("connecting");

		const state = await probe.waitFor((current) => (current.status === "connected" ? current : undefined));
		expect(state.error).toBeUndefined();
		expect(backend.sockets).toHaveLength(2);
	});

	it("收到 watch.end 或看不懂的消息：当作连接出了问题，断开重连", async () => {
		const backend = await startFakeBackend();
		const probe = openProbe({ url: backend.url, token: TOKEN, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));

		backend.sockets[0]?.send(JSON.stringify({ type: "watch.end", conversationId: 1, reason: "ended" }));
		await probe.waitFor(statusIs("reconnecting"));
		await probe.waitFor(statusIs("connected"));
		expect(backend.sockets).toHaveLength(2);

		backend.sockets[1]?.send("不是 JSON");
		await probe.waitFor(statusIs("reconnecting"));
		await probe.waitFor(statusIs("connected"));
		expect(backend.sockets).toHaveLength(3);
	});

	it("后端正在关闭时消息留在待发列表，重连后用同一个 requestId 重发；被拒绝的消息移出待发列表，显示原因", async () => {
		const submitted: string[] = [];
		const backend = await startFakeBackend((request) => {
			if (request.type !== "submit") return { ok: true, value: null };
			submitted.push(request.requestId);
			if (submitted.length === 1) return { ok: false, error: { code: "unavailable", message: "后端正在关闭" } };
			if (request.text === "会被拒绝") return { ok: false, error: { code: "bad_request", message: "/text：不对" } };
			return { ok: true, value: { submissionId: submitted.length } };
		});
		const probe = openProbe({ url: backend.url, token: TOKEN, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));

		probe.connection.send("第一条");
		await vi.waitFor(() => expect(submitted).toHaveLength(1));
		await realSleep(200);
		// 回应是"后端正在关闭"：消息保留，也不在这个连接上重发。
		expect(probe.connection.state.pending).toMatchObject([{ text: "第一条", status: "unconfirmed" }]);
		expect(submitted).toHaveLength(1);

		// 后端关闭连接，CLI 重连后重发。
		backend.sockets[0]?.close(1001);
		await probe.waitFor(statusIs("reconnecting"));
		await probe.waitFor((state) => (state.status === "connected" && state.pending.length === 0 ? true : undefined));
		expect(submitted).toHaveLength(2);
		expect(submitted[1]).toBe(submitted[0]);

		probe.connection.send("会被拒绝");
		const state = await probe.waitFor((current) => (current.pending.length === 0 ? current : undefined));
		expect(state.error).toBe("发送失败：/text：不对");
	});
});

describe("附上的笔记（简易后端）", () => {
	it("问视图里还没问过的用户消息；重新订阅以后再问一遍；推送比回应新时以推送为准；推送空的就去掉", async () => {
		/** 测试用的用户消息条目。 */
		const user = (id: number) => ({
			id,
			conversationId: 1,
			kind: "pi.user",
			model: [{ role: "user", content: `第 ${id} 条`, timestamp: id }],
		});
		/** 一条附上的笔记。 */
		const note = (id: string, content: string) => ({ id, content });
		const asked: number[][] = [];
		let reply: FakeReply | Promise<FakeReply> = {
			ok: true,
			value: { items: [{ entryId: 10, notes: [note("n1", "旧的")] }] },
		};
		const backend = await startFakeBackend((request) => {
			if (request.type !== "attachedNotes") return { ok: true, value: null };
			asked.push([...request.entryIds]);
			return reply;
		});
		const probe = openProbe({ url: backend.url, token: TOKEN, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));
		/** 在第 index 个连接上推送一条消息。 */
		const push = (index: number, message: object) => backend.sockets[index]?.send(JSON.stringify(message));
		const view = { conversation: { id: 1 }, entries: [user(10)], docs: {} };
		push(0, { type: "watch.value", conversationId: 1, value: view });
		await probe.waitFor((state) => (state.attachedNotes.get(10)?.[0]?.content === "旧的" ? true : undefined));
		expect(asked).toEqual([[10]]);

		// 断线重连：重新订阅以后，视图里的用户消息再问一遍。这次的回应先扣住，期间来了一条推送：以推送为准。
		const held = Promise.withResolvers<FakeReply>();
		reply = held.promise;
		backend.sockets[0]?.close(1001);
		await probe.waitFor(statusIs("reconnecting"));
		await probe.waitFor(statusIs("connected"));
		await vi.waitFor(() => expect(asked).toEqual([[10], [10]]));
		push(1, { type: "notes.attached", conversationId: 1, entryId: 10, notes: [note("n2", "推送的")] });
		await probe.waitFor((state) => (state.attachedNotes.get(10)?.[0]?.content === "推送的" ? true : undefined));
		held.resolve({ ok: true, value: { items: [{ entryId: 10, notes: [note("n3", "回应的")] }] } });
		await realSleep(200);
		expect(probe.connection.state.attachedNotes.get(10)).toEqual([note("n2", "推送的")]);

		// 推送空的：这条消息后面不再附任何笔记。
		push(1, { type: "notes.attached", conversationId: 1, entryId: 10, notes: [] });
		await probe.waitFor((state) => (state.attachedNotes.has(10) ? undefined : true));
	});

	it("断线期间笔记被删了：重连再问，回应里没列的条目去掉；问失败时旧的显示留着，下次再问", async () => {
		/** 测试用的用户消息条目。 */
		const user = (id: number) => ({
			id,
			conversationId: 1,
			kind: "pi.user",
			model: [{ role: "user", content: `第 ${id} 条`, timestamp: id }],
		});
		const kept = { id: "n1", content: "还在的" };
		const gone = { id: "n2", content: "断线时删掉的" };
		const asked: number[][] = [];
		let reply: FakeReply = {
			ok: true,
			value: {
				items: [
					{ entryId: 10, notes: [kept] },
					{ entryId: 11, notes: [gone] },
				],
			},
		};
		const backend = await startFakeBackend((request) => {
			if (request.type !== "attachedNotes") return { ok: true, value: null };
			asked.push([...request.entryIds]);
			return reply;
		});
		const probe = openProbe({ url: backend.url, token: TOKEN, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));
		const view = { conversation: { id: 1 }, entries: [user(10), user(11)], docs: {} };
		backend.sockets[0]?.send(JSON.stringify({ type: "watch.value", conversationId: 1, value: view }));
		await probe.waitFor((state) => (state.attachedNotes.size === 2 ? true : undefined));

		// 第一次重连：问失败了，旧的显示不动。
		reply = { ok: false, error: { code: "unavailable", message: "后端正在关闭" } };
		backend.sockets[0]?.close(1001);
		await probe.waitFor(statusIs("reconnecting"));
		await probe.waitFor(statusIs("connected"));
		await vi.waitFor(() => expect(asked).toHaveLength(2));
		await realSleep(100);
		expect([...probe.connection.state.attachedNotes.keys()]).toEqual([10, 11]);

		// 第二次重连：回应里只有条目 10，条目 11 的笔记在断线时被删了。
		reply = { ok: true, value: { items: [{ entryId: 10, notes: [kept] }] } };
		backend.sockets[1]?.close(1001);
		await probe.waitFor(statusIs("reconnecting"));
		await probe.waitFor(statusIs("connected"));
		await probe.waitFor((state) => (state.attachedNotes.has(11) ? undefined : true));
		expect(probe.connection.state.attachedNotes).toEqual(new Map([[10, [kept]]]));
	});
});

describe("新建、列出和切换对话", () => {
	/** 已经收到当前对话的视图时满足，返回展开后的视图。 */
	function viewed(state: ConnectionState): ConversationView | undefined {
		return flatten(state.view);
	}

	it("新建：沿用当前对话的模型，建好后切过去，只显示新对话的内容，并通知记下它", async () => {
		const { server, faux } = await startTestServer();
		faux.setResponses([fauxAssistantMessage("根对话的回答"), fauxAssistantMessage("新对话的回答")]);
		const saved: number[] = [];
		const probe = openProbe({
			url: urlOf(server.port),
			token: server.token,
			conversationId: 1,
			onConversationChange: async (id) => {
				saved.push(id);
			},
		});
		await probe.waitFor(statusIs("connected"));
		probe.connection.send("根对话的问题");
		await probe.waitFor(finishedWith("根对话的回答"));

		await probe.connection.create();
		const id = probe.connection.state.conversationId;
		expect(id).toBeGreaterThan(1);
		const empty = await probe.waitFor(viewed);
		expect(empty.conversation.id).toBe(id);
		expect(empty.entries).toEqual([]);
		expect(empty.docs["pi.agent"]).toMatchObject({ model: { provider: "faux", modelId: "faux-1" } });
		expect(saved).toEqual([id]);

		probe.connection.send("新对话的问题");
		const view = await probe.waitFor(finishedWith("新对话的回答"));
		expect(userTexts(view)).toEqual(["新对话的问题"]);
	});

	it("切换：切走的对话在后端接着回答；切回来先看到已经生成的部分，再接着流式输出到完整的回答", async () => {
		const { server, faux } = await startTestServer({ tokensPerSecond: 50 });
		faux.setResponses([fauxAssistantMessage(SLOW_ANSWER)]);
		const probe = openProbe({ url: urlOf(server.port), token: server.token, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));
		probe.connection.send("请慢慢回答");
		await probe.waitFor((state) => (streaming(state) && state.pending.length === 0 ? true : undefined));
		const before = liveText(flatten(probe.connection.state.view));

		await probe.connection.create();
		const other = await probe.waitFor(viewed);
		// 新对话里看不到根对话的内容，也看不到它正在生成的回答。
		expect(other.entries).toEqual([]);
		expect(liveText(other)).toBe("");

		await realSleep(300);
		await probe.connection.switchTo(1);
		expect(probe.connection.state.conversationId).toBe(1);
		const partial = await probe.waitFor((state) => {
			const text = liveText(flatten(state.view));
			return text === "" ? undefined : text;
		});
		// 切走期间后端照常在生成：切回来时已经比切走时多，但还没完。
		expect(partial.length).toBeGreaterThan(before.length);
		expect(partial.length).toBeLessThan(SLOW_ANSWER.length);
		const view = await probe.waitFor(finishedWith(SLOW_ANSWER));
		expect(userTexts(view)).toEqual(["请慢慢回答"]);
	}, 30_000);

	it("切换到不存在的对话：留在原处，提示没有这个对话，也不记下；切到当前对话本身什么都不做", async () => {
		const { server, faux } = await startTestServer();
		faux.setResponses([fauxAssistantMessage("收到")]);
		const saved: number[] = [];
		const probe = openProbe({
			url: urlOf(server.port),
			token: server.token,
			conversationId: 1,
			onConversationChange: async (id) => {
				saved.push(id);
			},
		});
		await probe.waitFor(statusIs("connected"));
		probe.connection.send("你好");
		const before = await probe.waitFor(finishedWith("收到"));
		const changes = probe.history.length;

		await probe.connection.switchTo(999_999);
		expect(probe.connection.state.error).toBe("没有对话 #999999");
		expect(probe.connection.state.conversationId).toBe(1);
		expect(viewed(probe.connection.state)?.entries).toEqual(before.entries);

		await probe.connection.switchTo(1);
		// 两次都没有换对话，视图也从没清空过。
		const after = probe.history.slice(changes);
		expect(after.every((state) => state.conversationId === 1 && state.view !== undefined)).toBe(true);
		expect(probe.connection.state.error).toBe("没有对话 #999999");
		expect(saved).toEqual([]);
	});

	it("有消息还没确认送达、或者断线时，不能新建和切换，并提示原因", async () => {
		const { server, connect: connectDirectly } = await startTestServer();
		const proxy = await startTcpProxy(server.port);
		const probe = openProbe({ url: urlOf(proxy.port), token: server.token, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));

		proxy.blockUpstream(true);
		probe.connection.send("还没送到");
		await probe.connection.create();
		expect(probe.connection.state.error).toBe("还有消息没确认送达，稍后再试");
		await probe.connection.switchTo(2);
		expect(probe.connection.state.error).toBe("还有消息没确认送达，稍后再试");

		proxy.refuse(true);
		proxy.drop();
		await probe.waitFor(statusIs("reconnecting"));
		await probe.connection.create();
		expect(probe.connection.state.error).toBe("没有连上后端，无法新建对话");
		await probe.connection.switchTo(2);
		expect(probe.connection.state.error).toBe("没有连上后端，无法切换对话");
		expect(await probe.connection.list()).toBeUndefined();
		expect(probe.connection.state.error).toBe("没有连上后端，无法读取对话列表");
		expect(probe.connection.state.conversationId).toBe(1);

		// 后端里确实没有多出对话：只有 #1 和后端启动时建的《日常》。
		const result = await (await connectDirectly()).request({ type: "list" });
		expect(result).toMatchObject({
			ok: true,
			value: { items: [{ conversationId: server.daily.id }, { conversationId: 1 }] },
		});
	});

	it("新建还没完成时，再新建或切换都不做，提示正在切换对话；完成后又能切换（简易后端）", async () => {
		const held = Promise.withResolvers<FakeReply>();
		const requests: Request["type"][] = [];
		const backend = await startFakeBackend((request) => {
			requests.push(request.type);
			// 扣住新建的回应，模拟后端还没处理完。
			return request.type === "create" ? held.promise : { ok: true, value: null };
		});
		const probe = openProbe({ url: backend.url, token: TOKEN, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));

		const creating = probe.connection.create();
		await vi.waitFor(() => expect(requests).toContain("create"));
		await probe.connection.switchTo(2);
		expect(probe.connection.state.error).toBe("正在切换对话，稍后再试");
		await probe.connection.create();
		expect(probe.connection.state.error).toBe("正在切换对话，稍后再试");
		// 后端只收到一次新建，也没收到切换前确认目标存在用的 entries。
		expect(requests.filter((type) => type === "create")).toHaveLength(1);
		expect(requests).not.toContain("entries");

		held.resolve({ ok: true, value: { conversationId: 5 } });
		await creating;
		expect(probe.connection.state.conversationId).toBe(5);
		await probe.connection.switchTo(1);
		expect(probe.connection.state.conversationId).toBe(1);
	});

	it("切换期间不收消息、文字退回；切换完成后发的消息到目标对话，断线后重发也到目标对话（简易后端）", async () => {
		const checked = Promise.withResolvers<FakeReply>();
		const requests: Request[] = [];
		const backend = await startFakeBackend((request) => {
			requests.push(request);
			// 扣住切换前确认目标存在的 entries：这段时间就是切换窗口。
			if (request.type === "entries") return checked.promise;
			// 第一次提交的回应不回：模拟消息到了后端、回应还在路上时断线。
			if (request.type === "submit" && submits(requests).length === 1) return new Promise<FakeReply>(() => {});
			if (request.type === "submit") return { ok: true, value: { submissionId: 9 } };
			return { ok: true, value: null };
		});
		const probe = openProbe({ url: backend.url, token: TOKEN, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));

		const switching = probe.connection.switchTo(2);
		await vi.waitFor(() => expect(requests.map((request) => request.type)).toContain("entries"));
		expect(probe.connection.send("切换中输入的")).toBe(false);
		expect(probe.connection.send("切换中又输入的")).toBe(false);
		expect(probe.connection.state.error).toBe("正在切换对话，稍后再试");
		expect(probe.connection.state.pending).toEqual([]);
		checked.resolve({ ok: true, value: { items: [] } });
		await switching;
		expect(probe.connection.state.conversationId).toBe(2);
		expect(probe.connection.state.error).toBeUndefined();

		expect(probe.connection.send("切换后输入的")).toBe(true);
		await vi.waitFor(() => expect(submits(requests)).toHaveLength(1));
		backend.sockets[0]?.terminate();
		await probe.waitFor((state) => (state.status === "connected" && state.pending.length === 0 ? true : undefined));
		// 后端收到的每条提交都发给 #2，重发用的是同一个 requestId；切换窗口里输入的一条也没发出去。
		const sent = submits(requests);
		expect(sent.map((request) => [request.conversationId, request.text])).toEqual([
			[2, "切换后输入的"],
			[2, "切换后输入的"],
		]);
		expect(sent[1]?.requestId).toBe(sent[0]?.requestId);
	});

	it("新建期间不收消息、文字退回；新建完成后发的消息到新对话（简易后端）", async () => {
		const created = Promise.withResolvers<FakeReply>();
		const requests: Request[] = [];
		const backend = await startFakeBackend((request) => {
			requests.push(request);
			if (request.type === "create") return created.promise;
			if (request.type === "submit") return { ok: true, value: { submissionId: 9 } };
			return { ok: true, value: null };
		});
		const probe = openProbe({ url: backend.url, token: TOKEN, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));

		const creating = probe.connection.create();
		await vi.waitFor(() => expect(requests.map((request) => request.type)).toContain("create"));
		expect(probe.connection.send("新建中输入的")).toBe(false);
		expect(probe.connection.state.error).toBe("正在切换对话，稍后再试");
		created.resolve({ ok: true, value: { conversationId: 5 } });
		await creating;

		expect(probe.connection.send("新建后输入的")).toBe(true);
		await probe.waitFor((state) => (state.pending.length === 0 ? true : undefined));
		expect(submits(requests).map((request) => [request.conversationId, request.text])).toEqual([[5, "新建后输入的"]]);
	});

	it("新建发出后没收到回应就断线：提示不确定是否已经新建，重连后不重发（简易后端）", async () => {
		const requests: Request["type"][] = [];
		const backend = await startFakeBackend((request) => {
			requests.push(request.type);
			// 新建的回应一直不来：模拟请求已经到了后端、回应还在路上时断线。
			return request.type === "create" ? new Promise<FakeReply>(() => {}) : { ok: true, value: null };
		});
		const probe = openProbe({ url: backend.url, token: TOKEN, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));

		const creating = probe.connection.create();
		await vi.waitFor(() => expect(requests).toContain("create"));
		backend.sockets[0]?.terminate();
		await creating;
		expect(probe.connection.state.error).toBe("不确定是否已经新建，用 /list 看看");
		expect(probe.connection.state.conversationId).toBe(1);

		// 重连成功以后，后端没有收到第二次新建。
		await probe.waitFor(statusIs("connected"));
		await realSleep(300);
		expect(backend.sockets).toHaveLength(2);
		expect(requests.filter((type) => type === "create")).toHaveLength(1);
	});

	it("列出对话：内容和后端给的一致，最近有活动的在前", async () => {
		const { server, faux } = await startTestServer();
		faux.setResponses([fauxAssistantMessage("收到")]);
		const probe = openProbe({ url: urlOf(server.port), token: server.token, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));
		await probe.connection.create();
		const created = probe.connection.state.conversationId;
		probe.connection.send("新对话里的问题");
		await probe.waitFor(finishedWith("收到"));

		const items = await probe.connection.list();
		// 还没有消息的按对话编号排，后端启动时建的《日常》比 #1 新。标题是后端给的：#1 写 Router，《日常》用 Router 起的标题。
		expect(items?.map((item) => [item.conversationId, item.title, item.busy])).toEqual([
			[created, "新对话里的问题", false],
			[server.daily.id, "日常", false],
			[1, "Router", false],
		]);
		expect(probe.connection.state.error).toBeUndefined();
	});

	it("记下的对话不存在（比如重置过数据目录）：改看 #1，提示一行，并通知记下 #1", async () => {
		const { server, faux } = await startTestServer();
		faux.setResponses([fauxAssistantMessage("收到")]);
		const saved: number[] = [];
		const probe = openProbe({
			url: urlOf(server.port),
			token: server.token,
			conversationId: 999_999,
			onConversationChange: async (id) => {
				saved.push(id);
			},
		});
		const state = await probe.waitFor((current) => (current.status === "connected" ? current : undefined));
		expect(state.conversationId).toBe(1);
		expect(state.error).toBe("对话 #999999 不存在，已改看 #1");
		await vi.waitFor(() => expect(saved).toEqual([1]));

		probe.connection.send("你好");
		const view = await probe.waitFor(finishedWith("收到"));
		expect(view.conversation.id).toBe(1);
	});

	it("记下当前对话失败：状态栏提示原因，切换照常完成", async () => {
		const { server } = await startTestServer();
		const probe = openProbe({
			url: urlOf(server.port),
			token: server.token,
			conversationId: 1,
			onConversationChange: async () => {
				throw new Error("磁盘满了");
			},
		});
		await probe.waitFor(statusIs("connected"));
		await probe.connection.create();
		const state = await probe.waitFor((current) => (current.error === undefined ? undefined : current));
		expect(state.error).toBe("没能记下当前对话：磁盘满了");
		expect(state.conversationId).toBeGreaterThan(1);
		const view = await probe.waitFor(viewed);
		expect(view.conversation.id).toBe(state.conversationId);
	});

	it("切换以后，原来那个对话的推送、watch.end 和补缺口的结果都被丢掉（简易后端）", async () => {
		/** 测试用的条目。 */
		const note = (id: number, conversationId: number) => ({ id, conversationId, kind: "test.note", data: { id } });
		/** 测试用的对话视图：before 是窗口前一条的编号。 */
		const viewOf = (conversationId: number, entries: object[], before?: number) => ({
			conversation: { id: conversationId },
			entries,
			...(before === undefined ? {} : { before }),
			docs: {},
		});
		const held = Promise.withResolvers<FakeReply>();
		let fillRequested = false;
		const backend = await startFakeBackend((request) => {
			if (request.type !== "entries") return { ok: true, value: null };
			if (request.conversationId === 2) return { ok: true, value: { items: [] } };
			// 对话 1 的补缺口：先扣住，切换以后再回。
			fillRequested = true;
			return held.promise;
		});
		const probe = openProbe({ url: backend.url, token: TOKEN, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));
		const socket = backend.sockets[0] as WebSocket;
		const push = (message: object) => socket.send(JSON.stringify(message));

		// 先有条目 10，再整体换成"窗口从 50 之后开始、只有条目 60"：中间出现缺口，CLI 开始补。
		push({ type: "watch.value", conversationId: 1, value: viewOf(1, [note(10, 1)]) });
		push({ type: "watch.ops", conversationId: 1, ops: [["r", viewOf(1, [note(60, 1)], 50)]] });
		await probe.waitFor((state) => (state.view?.items.some((item) => item.kind === "gap") ? true : undefined));
		await vi.waitFor(() => expect(fillRequested).toBe(true));

		const switching = probe.connection.switchTo(2);
		await switching;
		push({ type: "watch.value", conversationId: 2, value: viewOf(2, [note(70, 2)]) });
		await probe.waitFor((state) => (viewed(state)?.conversation.id === 2 ? true : undefined));

		// 原来那个对话的推送和 watch.end 还在路上，补缺口的结果也才回来。
		push({ type: "watch.ops", conversationId: 1, ops: [["r", viewOf(1, [note(80, 1)])]] });
		push({ type: "watch.end", conversationId: 1, reason: "stopped" });
		held.resolve({ ok: true, value: { items: [note(20, 1), note(30, 1)] } });
		await realSleep(300);

		const state = probe.connection.state;
		expect(state.status).toBe("connected");
		expect(state.conversationId).toBe(2);
		expect(viewed(state)?.entries.map((entry) => entry.id)).toEqual([70]);
		expect(backend.sockets).toHaveLength(1);
	});
});

describe("列出模型和换模型", () => {
	/** 当前对话视图里 pi.agent 记的模型；还没有视图时为 undefined。 */
	function modelIn(state: ConnectionState): ModelRef | undefined {
		return (state.view?.docs["pi.agent"] as { model?: ModelRef } | undefined)?.model;
	}

	it("列出模型；换模型后当前对话的模型随推送更新；没有这个模型时直接显示后端的说明", async () => {
		const { server } = await startTestServer();
		const probe = openProbe({ url: urlOf(server.port), token: server.token, conversationId: 1 });
		await probe.waitFor((state) => (modelIn(state)?.modelId === "faux-1" ? true : undefined));

		await probe.connection.setModel({ provider: "faux", modelId: "nope" });
		expect(probe.connection.state.error).toBe("没有模型 faux/nope");
		// 列出成功时清除上一次的失败原因。
		expect(await probe.connection.models()).toEqual({
			items: [
				{ provider: "faux", modelId: "faux-1" },
				{ provider: "faux", modelId: "faux-2" },
			],
		});
		expect(probe.connection.state.error).toBeUndefined();

		await probe.connection.setModel({ provider: "faux", modelId: "nope" });
		await probe.connection.setModel({ provider: "faux", modelId: "faux-2" });
		expect(probe.connection.state.error).toBeUndefined();
		await probe.waitFor((state) => (modelIn(state)?.modelId === "faux-2" ? true : undefined));
	});

	it("没连上时不能列出模型，也不能换模型，并提示原因", async () => {
		const probe = openProbe({ url: urlOf(await freePort()), token: TOKEN, conversationId: 1 });
		expect(await probe.connection.models()).toBeUndefined();
		expect(probe.connection.state.error).toBe("没有连上后端，无法读取模型列表");
		await probe.connection.setModel({ provider: "faux", modelId: "faux-2" });
		expect(probe.connection.state.error).toBe("没有连上后端，无法切换模型");
	});

	it("有消息还没确认送达时可以换；新建对话还没完成时不换，完成后换的是新对话（简易后端）", async () => {
		const submitted = Promise.withResolvers<FakeReply>();
		const created = Promise.withResolvers<FakeReply>();
		const requests: Request[] = [];
		const backend = await startFakeBackend((request) => {
			requests.push(request);
			if (request.type === "submit") return submitted.promise;
			if (request.type === "create") return created.promise;
			return { ok: true, value: null };
		});
		const probe = openProbe({ url: backend.url, token: TOKEN, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));
		const types = () => requests.map((request) => request.type);
		const faux2 = { provider: "faux", modelId: "faux-2" };

		probe.connection.send("还没确认送达");
		await vi.waitFor(() => expect(types()).toContain("submit"));
		await probe.connection.setModel(faux2);
		expect(probe.connection.state.error).toBeUndefined();
		expect(requests.at(-1)).toMatchObject({ type: "setModel", conversationId: 1, model: faux2 });
		submitted.resolve({ ok: true, value: { submissionId: 1 } });
		await probe.waitFor((state) => (state.pending.length === 0 ? true : undefined));

		const creating = probe.connection.create();
		await vi.waitFor(() => expect(types()).toContain("create"));
		await probe.connection.setModel(faux2);
		expect(probe.connection.state.error).toBe("正在切换对话，稍后再试");
		expect(types().filter((type) => type === "setModel")).toHaveLength(1);

		created.resolve({ ok: true, value: { conversationId: 5 } });
		await creating;
		await probe.connection.setModel(faux2);
		expect(requests.at(-1)).toMatchObject({ type: "setModel", conversationId: 5, model: faux2 });
	});

	it("整理模型保存失败给出原因，收到回应前断线时不重发", async () => {
		const model = { provider: "faux", modelId: "faux-2" };
		const requests: Request[] = [];
		const backend = await startFakeBackend((request) => {
			if (request.type !== "setDreamModel") return { ok: true, value: null };
			requests.push(request);
			if (requests.length === 1) return { ok: false, error: { code: "not_found", message: "没有这个模型" } };
			return new Promise<FakeReply>(() => {});
		});
		const probe = openProbe({ url: backend.url, token: TOKEN, conversationId: 1 });
		expect(await probe.connection.setDreamModel(model)).toBe(false);
		expect(probe.connection.state.error).toBe("没有连上后端，无法设置整理模型");
		await probe.waitFor(statusIs("connected"));
		expect(await probe.connection.setDreamModel(model)).toBe(false);
		expect(probe.connection.state.error).toBe("设置整理模型失败：没有这个模型");
		const saving = probe.connection.setDreamModel(model);
		await vi.waitFor(() => expect(requests).toHaveLength(2));
		expect(requests[1]).toEqual({ type: "setDreamModel", id: expect.any(String), model });
		backend.sockets[0]?.terminate();
		expect(await saving).toBe(false);
		expect(probe.connection.state.error).toBe("设置整理模型失败：连接断开，不确定是否已经保存，用 /model dream 查看");
		await probe.waitFor(statusIs("connected"));
		expect(requests).toHaveLength(2);
	});

	it("models.json 有问题时问题原样交出；后端回错、没收到回应就断线时提示原因（简易后端）", async () => {
		/** models 和 setModel 请求的回应；undefined 时一直不回。 */
		let reply: FakeReply | undefined;
		const requests: Request["type"][] = [];
		const backend = await startFakeBackend((request) => {
			requests.push(request.type);
			if (request.type !== "models" && request.type !== "setModel") return { ok: true, value: null };
			return reply ?? new Promise<FakeReply>(() => {});
		});
		const probe = openProbe({ url: backend.url, token: TOKEN, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));
		const faux2 = { provider: "faux", modelId: "faux-2" };

		const listed = { items: [faux2], problems: ["/providers/x/apiKey：不能为空"] };
		reply = { ok: true, value: listed };
		expect(await probe.connection.models()).toEqual(listed);

		reply = { ok: false, error: { code: "internal", message: "后端内部错误" } };
		expect(await probe.connection.models()).toBeUndefined();
		expect(probe.connection.state.error).toBe("读取模型列表失败：后端内部错误");
		await probe.connection.setModel(faux2);
		expect(probe.connection.state.error).toBe("切换模型失败：后端内部错误");

		reply = undefined;
		const listing = probe.connection.models();
		await vi.waitFor(() => expect(requests.at(-1)).toBe("models"));
		backend.sockets[0]?.terminate();
		expect(await listing).toBeUndefined();
		expect(probe.connection.state.error).toBe("读取模型列表失败：连接断开");

		// 换模型的请求可能已经到了后端：说不确定，让用户重连后看状态栏。
		await probe.waitFor(statusIs("connected"));
		const setting = probe.connection.setModel(faux2);
		await vi.waitFor(() => expect(requests.at(-1)).toBe("setModel"));
		backend.sockets[1]?.terminate();
		await setting;
		expect(probe.connection.state.error).toBe("切换模型失败：连接断开，不确定是否已经切换，重连后看状态栏");
	});
});

describe("读取用量和任务（B-8）", () => {
	it("读取所有对话的用量合计和后台的任务：内容和后端给的一致，成功时清除上一次的失败原因", async () => {
		const { server } = await startTestServer();
		const probe = openProbe({ url: urlOf(server.port), token: server.token, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));

		await probe.connection.setModel({ provider: "faux", modelId: "nope" });
		expect(probe.connection.state.error).toBe("没有模型 faux/nope");
		expect(await probe.connection.usage()).toEqual(await server.harness.usage(BACKGROUND_CONTEXT));
		expect(probe.connection.state.error).toBeUndefined();

		await probe.connection.setModel({ provider: "faux", modelId: "nope" });
		expect(await probe.connection.tasks()).toEqual({ now: expect.any(Number), groups: [] });
		expect(probe.connection.state.error).toBeUndefined();

		await probe.connection.setModel({ provider: "faux", modelId: "nope" });
		expect(await probe.connection.mcp()).toEqual({ items: [] });
		expect(probe.connection.state.error).toBeUndefined();
	});

	it("没连上时不能读取用量和任务，并提示原因", async () => {
		const probe = openProbe({ url: urlOf(await freePort()), token: TOKEN, conversationId: 1 });
		expect(await probe.connection.usage()).toBeUndefined();
		expect(probe.connection.state.error).toBe("没有连上后端，无法读取用量");
		expect(await probe.connection.tasks()).toBeUndefined();
		expect(probe.connection.state.error).toBe("没有连上后端，无法读取任务");
		expect(await probe.connection.mcp()).toBeUndefined();
		expect(probe.connection.state.error).toBe("没有连上后端，无法重载 MCP 服务");
	});
});

describe("识别接口地址和添加厂商", () => {
	// 虚构的地址和密钥；这些测试不请求模型。
	const KEY = "test-key-connection-add";
	const proxy = { baseUrl: "https://proxy.example.com/v1", apiKey: KEY, models: [{ id: "model-a" }] };

	it("识别地址：认得出时返回厂商并清除失败原因，认不出时直接显示后端的说明；用假模型的后端不能添加", async () => {
		const { server } = await startTestServer();
		const probe = openProbe({ url: urlOf(server.port), token: server.token, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));

		expect(await probe.connection.resolveProvider("ftp://example.com")).toBeUndefined();
		expect(probe.connection.state.error).toBe("接口地址要以 http:// 或 https:// 开头");
		expect(await probe.connection.resolveProvider("https://api.deepseek.com/v1")).toEqual({
			provider: "deepseek",
			builtin: true,
		});
		expect(probe.connection.state.error).toBeUndefined();

		expect(await probe.connection.addProvider({ baseUrl: "https://api.deepseek.com", apiKey: KEY })).toBeUndefined();
		expect(probe.connection.state.error).toBe("添加厂商失败：这个后端用的是固定的模型，不能添加厂商");
	});

	it("添加厂商：成功时返回厂商和是不是新加的；models.json 写错时失败并列出问题；密钥不出现在任何状态里", async () => {
		const file = await startFileServer({ providers: { "my-proxy": proxy } });
		const probe = openProbe({ url: urlOf(file.server.port), token: file.server.token, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));

		// 先留下一个失败原因：添加成功时应当清除它。
		await probe.connection.resolveProvider("ftp://example.com");
		expect(probe.connection.state.error).toBe("接口地址要以 http:// 或 https:// 开头");
		const builtin = { baseUrl: "https://api.deepseek.com", apiKey: KEY };
		expect(await probe.connection.addProvider(builtin)).toEqual({ provider: "deepseek", created: true });
		expect(probe.connection.state.error).toBeUndefined();
		expect(await probe.connection.addProvider(builtin)).toEqual({ provider: "deepseek", created: false });
		expect(probe.connection.state.error).toBeUndefined();

		await file.writeModels({ providers: { "my-proxy": { ...proxy, api: "anthropic-messages" } } });
		const custom = { baseUrl: "https://other.example.com", apiKey: KEY, modelIds: ["m1"] };
		expect(await probe.connection.addProvider(custom)).toBeUndefined();
		expect(probe.connection.state.error).toBe(
			"添加厂商失败：models.json 有问题，先改好再添加：\n  /providers/my-proxy/api：取值不对",
		);
		expect(JSON.stringify(probe.history)).not.toContain(KEY);
	});

	it("识别期间中止（添加框按了 Esc）：结果迟到时不管，失败原因不变（简易后端）", async () => {
		/** 每次识别地址的回应，由测试决定什么时候回。 */
		const replies: PromiseWithResolvers<FakeReply>[] = [];
		const backend = await startFakeBackend((request) => {
			if (request.type !== "resolveProvider") return { ok: true, value: null };
			const reply = Promise.withResolvers<FakeReply>();
			replies.push(reply);
			return reply.promise;
		});
		const probe = openProbe({ url: backend.url, token: TOKEN, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));
		const reason = "接口地址要以 http:// 或 https:// 开头";
		const unknown: FakeReply = { ok: false, error: { code: "bad_request", message: reason } };

		// 认不出的结果迟到：不显示。
		const first = new AbortController();
		const failing = probe.connection.resolveProvider("ftp://example.com", first.signal);
		await vi.waitFor(() => expect(replies).toHaveLength(1));
		first.abort();
		replies[0]?.resolve(unknown);
		expect(await failing).toBeUndefined();
		expect(probe.connection.state.error).toBeUndefined();

		// 没中止的照常显示。认出来的结果迟到：不清除这个失败原因。
		const shown = probe.connection.resolveProvider("ftp://example.com");
		await vi.waitFor(() => expect(replies).toHaveLength(2));
		replies[1]?.resolve(unknown);
		await shown;
		expect(probe.connection.state.error).toBe(reason);
		const second = new AbortController();
		const resolving = probe.connection.resolveProvider("https://api.deepseek.com", second.signal);
		await vi.waitFor(() => expect(replies).toHaveLength(3));
		second.abort();
		replies[2]?.resolve({ ok: true, value: { provider: "deepseek", builtin: true } });
		expect(await resolving).toBeUndefined();
		expect(probe.connection.state.error).toBe(reason);

		// 中止以后断线：也不写"识别接口地址失败：连接断开"。
		const third = new AbortController();
		const dropped = probe.connection.resolveProvider("https://api.deepseek.com", third.signal);
		await vi.waitFor(() => expect(replies).toHaveLength(4));
		third.abort();
		backend.sockets[0]?.terminate();
		expect(await dropped).toBeUndefined();
		expect(probe.connection.state.error).toBe(reason);
	});

	it("没连上时不能识别地址，也不能添加", async () => {
		const probe = openProbe({ url: urlOf(await freePort()), token: TOKEN, conversationId: 1 });
		expect(await probe.connection.resolveProvider("https://api.deepseek.com")).toBeUndefined();
		expect(probe.connection.state.error).toBe("没有连上后端，无法添加厂商");
		expect(await probe.connection.addProvider({ baseUrl: "https://api.deepseek.com", apiKey: KEY })).toBeUndefined();
		expect(probe.connection.state.error).toBe("没有连上后端，无法添加厂商");
	});

	it("后端回别的错、没收到回应就断线：提示原因；添加时说不确定是否已经保存（简易后端）", async () => {
		/** resolveProvider 和 addProvider 的回应；undefined 时一直不回。 */
		let reply: FakeReply | undefined;
		const requests: Request["type"][] = [];
		const backend = await startFakeBackend((request) => {
			requests.push(request.type);
			if (request.type !== "resolveProvider" && request.type !== "addProvider") return { ok: true, value: null };
			return reply ?? new Promise<FakeReply>(() => {});
		});
		const probe = openProbe({ url: backend.url, token: TOKEN, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));

		reply = { ok: false, error: { code: "internal", message: "后端内部错误" } };
		expect(await probe.connection.resolveProvider("https://api.deepseek.com")).toBeUndefined();
		expect(probe.connection.state.error).toBe("识别接口地址失败：后端内部错误");

		reply = undefined;
		const resolving = probe.connection.resolveProvider("https://api.deepseek.com");
		await vi.waitFor(() => expect(requests.at(-1)).toBe("resolveProvider"));
		backend.sockets[0]?.terminate();
		expect(await resolving).toBeUndefined();
		expect(probe.connection.state.error).toBe("识别接口地址失败：连接断开");

		await probe.waitFor(statusIs("connected"));
		const adding = probe.connection.addProvider({ baseUrl: "https://api.deepseek.com", apiKey: KEY });
		await vi.waitFor(() => expect(requests.at(-1)).toBe("addProvider"));
		backend.sockets[1]?.terminate();
		expect(await adding).toBeUndefined();
		expect(probe.connection.state.error).toBe("添加厂商失败：连接断开，不确定是否已经保存，用 /model 看看");
		// 不重发：重连以后后端没有收到第二次添加。
		await probe.waitFor(statusIs("connected"));
		await realSleep(300);
		expect(requests.filter((type) => type === "addProvider")).toHaveLength(1);
	});
});

describe("心跳（假定时器）", () => {
	it("超过 45 秒没收到 ping 就断开，1 秒后重连；收到 ping 会重新计时", async () => {
		const backend = await startFakeBackend();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		const probe = openProbe({ url: backend.url, token: TOKEN, conversationId: 1 });
		await probe.waitFor(statusIs("connected"));

		// 第 30 秒收到一次 ping，从这里重新计时。CLI 回 pong 时已经处理过这个 ping。
		vi.advanceTimersByTime(30_000);
		const first = backend.sockets[0];
		first?.ping();
		await once(first as WebSocket, "pong");
		vi.advanceTimersByTime(44_999);
		await realSleep(100);
		expect(probe.connection.state.status).toBe("connected");

		// 距离上次 ping 满 45 秒：断开，再过 1 秒重连。
		vi.advanceTimersByTime(1);
		await probe.waitFor(statusIs("reconnecting"));
		expect(probe.connection.state.connectFailure).toBe(`连不上后端（${backend.url}）：超过 45 秒没有收到后端的消息`);
		vi.advanceTimersByTime(999);
		await realSleep(100);
		expect(backend.sockets).toHaveLength(1);
		vi.advanceTimersByTime(1);
		await probe.waitFor(statusIs("connected"));
		expect(backend.sockets).toHaveLength(2);
		expect(probe.connection.state.connectFailure).toBeUndefined();
	});

	it("握手卡住也算断线：从发起连接算起 45 秒还没连上就断开，1 秒后重连", async () => {
		const backend = await startFakeBackend();
		const proxy = await startTcpProxy(Number(new URL(backend.url).port));
		// 代理丢掉后端发来的数据：后端回的 101 到不了 CLI，握手一直完成不了。
		proxy.blockDownstream(true);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		const probe = openProbe({ url: urlOf(proxy.port), token: TOKEN, conversationId: 1 });
		// 后端那边已经接受了连接，只是 CLI 收不到回应。
		await until(() => backend.sockets.length === 1);
		vi.advanceTimersByTime(44_999);
		await realSleep(100);
		expect(probe.connection.state.status).toBe("connecting");
		expect(backend.sockets[0]?.readyState).toBe(WebSocket.OPEN);

		// 满 45 秒：CLI 断开这次连接（状态再通知一次，后端那边的连接也关了）。之后放行后端的数据，1 秒后重连就能连上。
		const changes = probe.history.length;
		vi.advanceTimersByTime(1);
		await until(() => probe.history.length > changes && backend.sockets[0]?.readyState === WebSocket.CLOSED);
		expect(probe.connection.state.connectFailure).toBe(
			`连不上后端（${urlOf(proxy.port)}）：超过 45 秒没有收到后端的消息`,
		);
		proxy.blockDownstream(false);
		vi.advanceTimersByTime(999);
		await realSleep(100);
		expect(proxy.connections).toBe(1);
		vi.advanceTimersByTime(1);
		await probe.waitFor(statusIs("connected"));
		expect(proxy.connections).toBe(2);
		expect(backend.sockets).toHaveLength(2);
	});
});

/** 每 20 毫秒检查一次，直到 check 返回 true，最多等 5 秒。用真实的计时器等，假计时器的测试里也能用。 */
async function until(check: () => boolean): Promise<void> {
	for (let waited = 0; !check(); waited += 20) {
		if (waited >= 5000) throw new Error("等了 5 秒，条件仍未满足");
		await realSleep(20);
	}
}
