import { once } from "node:events";
import { connect as connectTcp } from "node:net";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { WatchHandle } from "@earendil-works/pi-durable";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { WebSocket } from "ws";
import type { Result, ServerMessage } from "../src/protocol/messages.ts";
import { acquireLock } from "../src/server/data-dir.ts";
import { startTcpProxy } from "./fixtures/tcp-proxy.ts";
import { connect as connectTo, handshakeStatus, type TestClient } from "./fixtures/test-client.ts";
import { startTestServer } from "./fixtures/test-server.ts";
import { answers, isIdle } from "./fixtures/view.ts";

/** 等到编号为 id 的回应（id 为 null 时，等到第一条拿不到编号的回应）。 */
function resultOf(client: TestClient, id: string | null): Promise<Result> {
	return client.waitFor(() => client.messages.find((m): m is Result => m.type === "result" && m.id === id));
}

/** 一条错误回应的错误码和说明。 */
function errorOf(result: Result): { code: string; message: string } | undefined {
	return result.ok ? undefined : result.error;
}

/** 毫秒级的真实等待（心跳测试里 setInterval 是假的，setTimeout 仍是真的）。 */
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("握手", () => {
	it("没有令牌、令牌错误、带 Origin 头都被拒绝；令牌正确时能连上", async () => {
		const { server } = await startTestServer();
		const { port, token } = server;
		expect(await handshakeStatus(port, {})).toBe(401);
		expect(await handshakeStatus(port, { Authorization: `Bearer ${"x".repeat(token.length)}` })).toBe(401);
		expect(await handshakeStatus(port, { Authorization: "Bearer short" })).toBe(401);
		expect(await handshakeStatus(port, { Authorization: token })).toBe(401);
		expect(await handshakeStatus(port, { Authorization: `Bearer ${token}`, Origin: "http://localhost" })).toBe(403);
		expect(await handshakeStatus(port, { Authorization: `Bearer ${token}` })).toBe(101);
	});

	it("普通 HTTP 请求回 426", async () => {
		const { server } = await startTestServer();
		const response = await fetch(`http://127.0.0.1:${server.port}/`);
		expect(response.status).toBe(426);
	});
});

describe("协议", () => {
	it("格式错误的消息回 bad_request，同一连接上后面的请求照常处理", async () => {
		const { connect } = await startTestServer();
		const client = await connect();

		client.sendRaw("{oops");
		expect(await resultOf(client, null)).toEqual({
			type: "result",
			id: null,
			ok: false,
			error: { code: "bad_request", message: "不是合法的 JSON" },
		});
		client.sendRaw(JSON.stringify({ type: "watch", id: "x1" }));
		expect(errorOf(await resultOf(client, "x1"))).toEqual({
			code: "bad_request",
			message: "/conversationId：缺少这个字段",
		});
		client.sendRaw(JSON.stringify({ type: "delete", id: "x2", conversationId: 1 }));
		expect(errorOf(await resultOf(client, "x2"))?.code).toBe("bad_request");

		expect(await client.request({ type: "watch", conversationId: 1 })).toMatchObject({ ok: true, value: null });
	});

	it("编号超过 JavaScript 的最大安全整数（比如 watch 的 from 是 1e300）时回 bad_request，不当作内部错误", async () => {
		const { connect, logs } = await startTestServer();
		const client = await connect();
		const tooLarge = { code: "bad_request", message: "/from：超出允许的范围" };
		client.sendRaw('{"type":"watch","id":"w1","conversationId":1,"from":1e300}');
		expect(errorOf(await resultOf(client, "w1"))).toEqual(tooLarge);
		client.sendRaw(`{"type":"watch","id":"w2","conversationId":1,"from":${2 ** 53}}`);
		expect(errorOf(await resultOf(client, "w2"))).toEqual(tooLarge);
		expect(logs.filter((line) => line.includes("处理请求时出错"))).toEqual([]);
		// 最大安全整数本身可以：没有这么大的条目，从它开始看是空的。
		expect(await client.request({ type: "watch", conversationId: 1, from: Number.MAX_SAFE_INTEGER })).toMatchObject({
			ok: true,
		});
	});

	it("submit 的 requestId 以后端自己送消息用的前缀开头时回 bad_request、不存；别的带冒号的编号照常", async () => {
		const { faux, connect } = await startTestServer();
		faux.setResponses([fauxAssistantMessage("好的")]);
		const client = await connect();
		await client.request({ type: "watch", conversationId: 1 });
		/** 对话里现在的用户消息条目。 */
		const userEntries = async () => {
			const page = await client.request({
				type: "entries",
				conversationId: 1,
				query: { order: "ascending" },
				limit: 50,
			});
			if (!page.ok) throw new Error(page.error.message);
			return (page.value as { items: { kind: string }[] }).items.filter((entry) => entry.kind === "pi.user");
		};
		for (const prefix of ["schedule:", "bg-command:", "relay-answer:", "relay:"]) {
			const refused = await client.request({
				type: "submit",
				conversationId: 1,
				requestId: `${prefix}my-calendar`,
				text: "用户自己说的话",
			});
			expect(errorOf(refused)).toEqual({
				code: "bad_request",
				message: `/requestId：不能以 ${prefix} 开头，这个前缀留给后端自己送的消息`,
			});
		}
		expect(await userEntries()).toHaveLength(0);
		const accepted = await client.request({
			type: "submit",
			conversationId: 1,
			requestId: "entry:one",
			text: "用户自己说的话",
		});
		expect(accepted).toMatchObject({ ok: true });
		await client.waitFor(
			() => (answers(client.views.get(1)).length === 1 && isIdle(client.views.get(1))) || undefined,
		);
		expect(await userEntries()).toHaveLength(1);
	});

	it("对话不存在时回 not_found", async () => {
		const { connect } = await startTestServer();
		const client = await connect();
		const requests = [
			{ type: "watch", conversationId: 999 },
			{ type: "submit", conversationId: 999, requestId: "r-1", text: "你好" },
			{ type: "abort", conversationId: 999 },
			{ type: "entries", conversationId: 999, query: {}, limit: 10 },
		] as const;
		for (const request of requests) {
			expect(errorOf(await client.request(request))).toEqual({
				code: "not_found",
				message: "没有编号为 999 的对话",
			});
		}
	});

	it("watch 先回 result 再推送 watch.value；重复 watch 回 already_watching；unwatch 后推送 watch.end", async () => {
		const { connect } = await startTestServer();
		const client = await connect();

		const watched = await client.request({ type: "watch", conversationId: 1 });
		await client.waitFor(() => client.views.get(1));
		const types = client.messages.map((m) => m.type);
		expect(types.indexOf("result")).toBeLessThan(types.indexOf("watch.value"));
		expect(watched).toMatchObject({ ok: true });

		expect(errorOf(await client.request({ type: "watch", conversationId: 1 }))?.code).toBe("already_watching");
		expect(await client.request({ type: "unwatch", conversationId: 1 })).toMatchObject({ ok: true, value: null });
		await client.waitFor(() => client.messages.find((m) => m.type === "watch.end"));
		expect(client.messages.find((m) => m.type === "watch.end")).toEqual({
			type: "watch.end",
			conversationId: 1,
			reason: "stopped",
		});
		expect(errorOf(await client.request({ type: "unwatch", conversationId: 1 }))?.code).toBe("not_watching");
		// 停掉之后可以重新 watch。
		expect(await client.request({ type: "watch", conversationId: 1 })).toMatchObject({ ok: true });
	});

	it("同时到达的两个 watch，一个成功，另一个回 already_watching", async () => {
		const { connect } = await startTestServer();
		const client = await connect();
		const results = await Promise.all([
			client.request({ type: "watch", conversationId: 1 }),
			client.request({ type: "watch", conversationId: 1 }),
		]);
		expect(results.map((result) => (result.ok ? "ok" : result.error.code)).sort()).toEqual([
			"already_watching",
			"ok",
		]);
		await client.waitFor(() => client.views.get(1));
		expect(client.messages.filter((m) => m.type === "watch.value")).toHaveLength(1);
	});

	it("entries 按条件分页读取；cursor 不是上一页给出的值时回 bad_request", async () => {
		const { faux, connect } = await startTestServer();
		faux.setResponses([fauxAssistantMessage("第一条回答")]);
		const client = await connect();
		await client.request({ type: "watch", conversationId: 1 });
		await client.request({ type: "submit", conversationId: 1, requestId: "r-1", text: "第一条消息" });
		await client.waitFor(
			() => (answers(client.views.get(1)).length === 1 && isIdle(client.views.get(1))) || undefined,
		);

		const first = await client.request({
			type: "entries",
			conversationId: 1,
			query: { order: "ascending" },
			limit: 1,
		});
		if (!first.ok) throw new Error("读取条目失败");
		const page = first.value as { items: { kind: string }[]; next?: Record<string, unknown> };
		expect(page.items.map((entry) => entry.kind)).toEqual(["pi.user"]);
		expect(page.next).toBeDefined();
		// 下一页接着上一页：第一次请求前，pi-durable 在用户消息后面写了一条带工具清单的 pi.system。
		const second = await client.request({
			type: "entries",
			conversationId: 1,
			query: { order: "ascending" },
			limit: 1,
			cursor: page.next,
		});
		expect((second as { value: { items: { kind: string }[] } }).value.items.map((entry) => entry.kind)).toEqual([
			"pi.system",
		]);

		const bad = await client.request({
			type: "entries",
			conversationId: 1,
			query: {},
			limit: 1,
			cursor: { bogus: true },
		});
		expect(errorOf(bad)).toEqual({ code: "bad_request", message: "/cursor：不是上一页给出的值" });
	});

	it("单条消息超过 1 MiB 时断开这个连接，后端照常服务", async () => {
		const { connect } = await startTestServer();
		const big = await connect();
		big.sendRaw("x".repeat(1024 * 1024 + 1));
		expect(await big.closed).toBe(1009);

		const client = await connect();
		expect(await client.request({ type: "watch", conversationId: 1 })).toMatchObject({ ok: true });
	});
});

describe("连接断开", () => {
	it("停掉这个连接的所有 watch：pi-durable 那边的 watch 都以 stopped 结束", async () => {
		const { server, connect } = await startTestServer();
		// 盯住 pi-durable 对话实现类原型上的 watch()，拿到网关打开的 watch 句柄。
		const watch = vi.spyOn(Object.getPrototypeOf(server.root), "watch");
		onTestFinished(() => watch.mockRestore());
		const client = await connect();
		const created = await client.request({ type: "create", modelFrom: 1 });
		if (!created.ok) throw new Error(created.error.message);
		const { conversationId } = created.value as { conversationId: number };
		await client.request({ type: "watch", conversationId: 1 });
		await client.request({ type: "watch", conversationId });
		const handles = (await Promise.all(watch.mock.results.map((result) => result.value))) as WatchHandle<unknown>[];
		expect(handles).toHaveLength(2);

		client.socket.terminate();
		// 停掉的 watch 很快结束；没停掉的话 closed 一直不完成，两秒后按"还在看"算。
		const ends = await Promise.all(
			handles.map((handle) => Promise.race([handle.closed, sleep(2000).then(() => "还在看")])),
		);
		expect(ends).toEqual([{ kind: "stopped" }, { kind: "stopped" }]);
	});
});

describe("心跳", () => {
	it("上一轮 ping 没有回 pong 的连接被断开，正常回 pong 的连接还在", async () => {
		// 只把 setInterval 换成假的，好把时间快进 30 秒；setTimeout 和网络仍是真的。
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			const { connect } = await startTestServer();
			const normal = await connect();
			const silent = await connect({ autoPong: false });

			vi.advanceTimersByTime(30_000); // 第一轮：标记为未回应，各发一个 ping
			await sleep(200); // 等正常的客户端回 pong
			vi.advanceTimersByTime(30_000); // 第二轮：没回 pong 的连接被断开

			expect(await silent.closed).toBe(1006);
			expect(normal.socket.readyState).toBe(WebSocket.OPEN);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("关闭", () => {
	it("推送 watch.end（ended），用 1001 关闭连接，不再接受新连接，释放单实例锁", async () => {
		const { server, connect, dataDir } = await startTestServer();
		const client = await connect();
		await client.request({ type: "watch", conversationId: 1 });
		await client.waitFor(() => client.views.get(1));

		await server.close();
		expect(await client.closed).toBe(1001);
		expect(client.messages.at(-1)).toEqual<ServerMessage>({ type: "watch.end", conversationId: 1, reason: "ended" });
		await expect(handshakeStatus(server.port, { Authorization: `Bearer ${server.token}` })).rejects.toThrow();
		acquireLock(dataDir)();
	});

	it("有客户端不读数据时最多等 5 秒，到时强行断开剩下的连接，关闭照常完成", async () => {
		// 上下文窗口放大，免得这些大消息触发压缩。
		const { server, faux, connect } = await startTestServer({ contextWindow: 100_000_000 });
		faux.setResponses(Array.from({ length: 20 }, () => fauxAssistantMessage("好")));
		// 20 条约 900 KB 的消息：对话视图约 18 MB，比本机的网络缓冲区大得多。
		const writer = await connect();
		const big = "测".repeat(300_000);
		for (let i = 0; i < 20; i++) {
			const result = await writer.request({
				type: "submit",
				conversationId: 1,
				requestId: `big-${i}`,
				text: `${i}${big}`,
			});
			expect(result.ok).toBe(true);
		}
		// 经代理订阅，代理不读后端发来的数据：watch.value 积在缓冲区里，后端的发送一直交不出去。
		const proxy = await startTcpProxy(server.port);
		const stalled = await connectTo(proxy.port, server.token);
		proxy.stallDownstream(true);
		stalled.sendRaw(JSON.stringify({ type: "watch", id: "w", conversationId: 1 }));
		// 后端收到 watch、开始推送只要几毫秒，但客户端这边什么也看不到，只能等一会儿。
		await sleep(1000);

		const started = Date.now();
		await server.close();
		const elapsed = Date.now() - started;
		// 等满了 5 秒的上限（不到 5 秒说明推送没有卡住，没测到要测的情况），并且没有一直等下去。
		expect(elapsed).toBeGreaterThanOrEqual(4900);
		expect(elapsed).toBeLessThan(10_000);
	}, 30_000);

	it("有只发了半截 HTTP 请求的连接时，不等 Node 的请求头超时（60 秒），几秒内关完，并断开那个连接", async () => {
		const { server } = await startTestServer();
		// 只发请求行和一个请求头，不发结束的空行：这个请求一直没发完。
		const socket = connectTcp(server.port, "127.0.0.1");
		await once(socket, "connect");
		socket.on("error", () => {});
		const closed = once(socket, "close");
		socket.write("GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n");
		// 等后端收到这半截请求。
		await sleep(200);

		const started = Date.now();
		await server.close();
		expect(Date.now() - started).toBeLessThan(3_000);
		await closed;
	}, 20_000);
});
