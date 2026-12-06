import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearTimeout as realClearTimeout, setTimeout as realSetTimeout } from "node:timers";
import { setTimeout as realSleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationView, Cursor, EntryRecord, Page } from "@earendil-works/pi-durable";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import {
	type Connection,
	type ConnectionOptions,
	type ConnectionState,
	type ConnectionStatus,
	MAX_TEXT_BYTES,
	openConnection,
	reconnectDelay,
} from "../src/cli/connection.ts";
import type { ErrorCode, Request } from "../src/protocol/messages.ts";
import { type Server, startServer } from "../src/server/serve.ts";
import { type ChildServerOptions, killChild, spawnServer } from "./fixtures/child-server.ts";
import { fauxModels } from "./fixtures/faux-models.ts";
import { startTcpProxy } from "./fixtures/tcp-proxy.ts";
import { connect, type TestClient } from "./fixtures/test-client.ts";
import { startTestServer } from "./fixtures/test-server.ts";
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

/**
 * 简易后端：接受任何令牌，按 reply 回应每个请求，从不主动 ping，也不推送视图。用来单独测试心跳和出错的情况。
 * sockets 是它接受的连接，按顺序。测试结束时断开所有连接并关闭。
 */
async function startFakeBackend(reply: (request: Request) => FakeReply = () => ({ ok: true, value: null })) {
	const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
	await once(server, "listening");
	const sockets: WebSocket[] = [];
	server.on("connection", (socket) => {
		sockets.push(socket);
		socket.on("message", (data) => {
			const request = JSON.parse(data.toString()) as Request;
			socket.send(JSON.stringify({ type: "result", id: request.id, ...reply(request) }));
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
	it("后端还没启动时一直重试，消息等待发送；后端启动后自动连上，消息发出并得到回答", async () => {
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

		await startInProcess(dataDir, port, ["你好，我在"]);
		const view = await probe.waitFor(finishedWith("你好，我在"));
		expect(userTexts(view)).toEqual(["你好"]);
		expect(answers(view)).toEqual([{ text: "你好，我在", stopReason: "stop" }]);
		// 从没连上过，所以中间一直是"连接中"，不是"重连中"。
		expect(probe.history.map((state) => state.status)).not.toContain("reconnecting");
	}, 30_000);

	it("令牌被拒绝：停止重试，提示删掉 config.json 里的 token", async () => {
		const { server } = await startTestServer();
		const proxy = await startTcpProxy(server.port);
		const probe = openProbe({ url: urlOf(proxy.port), token: "test-token-wrong", conversationId: 1 });
		const state = await probe.waitFor((current) => (current.status === "rejected" ? current : undefined));
		expect(state.error).toBe("令牌被拒绝：删掉 cli/config.json 里的 token，再重新打开 tga cli");

		// 等过第一次重连的间隔，确认没有再连。
		await realSleep(1500);
		expect(proxy.connections).toBe(1);
	});

	it("回答过程中断线：重连后补齐，最终内容和一直连着的客户端一致（完成标准第 6 条）", async () => {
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

describe("后端重启（完成标准第 7 条）", () => {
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
		vi.advanceTimersByTime(999);
		await realSleep(100);
		expect(backend.sockets).toHaveLength(1);
		vi.advanceTimersByTime(1);
		await probe.waitFor(statusIs("connected"));
		expect(backend.sockets).toHaveLength(2);
	});
});
