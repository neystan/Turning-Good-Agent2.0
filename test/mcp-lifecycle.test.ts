// MCP 工具（规格 3.20）：经真实网关、定时任务和子对话观察工具清单，以服务收到的请求为准。
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import { type ConversationId, createRegistry, type TaskId } from "@earendil-works/pi-durable";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { MCP_CONTENT_NOTICE } from "../src/server/extension.ts";
import { McpServices } from "../src/server/mcp/services.ts";
import { startServer } from "../src/server/serve.ts";
import { killChild, spawnServer } from "./fixtures/child-server.ts";
import { FakeClock } from "./fixtures/fake-clock.ts";
import { fakeMcp, reload } from "./fixtures/fake-mcp.ts";
import { fauxModels } from "./fixtures/faux-models.ts";
import { ask, calls, entries, results, start, tempDataDir } from "./fixtures/memory-server.ts";
import { connect, createWorker } from "./fixtures/test-client.ts";
import { messageText } from "./fixtures/view.ts";

const ctx = BACKGROUND_CONTEXT;
const SECRET = "fictional-b11-header";
const LOOKUP = "mcp__catalog__lookup";
const POST = "mcp__catalog__post";
const tools = ["lookup", "post"].map((name) => ({ name, inputSchema: { type: "object" } }));

/** 两个工具均由服务提供。测试在对话之外更换权限，模型始终尝试调用它们。 */
function catalog() {
	return fakeMcp(({ method }) =>
		method === "tools/list" ? { result: { tools } } : { result: { content: [{ type: "text", text: "示例结果" }] } },
	);
}

/** 每次只改变白名单或测试指定的虚构请求头。 */
function configure(dir: string, url: string, enabledTools: string[], token = SECRET) {
	return writeFile(
		join(dir, "mcp.json"),
		JSON.stringify({
			mcpServers: { catalog: { type: "http", url, headers: { Authorization: token }, enabledTools } },
		}),
	);
}

/** 只取这一轮真正提供的工具，历史里的调用名或已经删除的旧声明不算。 */
function current(context: TranscriptContext) {
	return getCurrentTools(context.messages)
		.filter((tool) => tool.name.startsWith("mcp__"))
		.map((tool) => tool.name);
}

describe("MCP 在后台对话中的权限", () => {
	it("已经派出的子 agent 再收到任务时，能用新开放的工具，旧工具不会收到请求", async () => {
		const dir = await tempDataDir();
		const site = await catalog();
		await configure(dir, site.url, ["lookup"]);
		const { server, faux, logs } = await start(dir);
		const client = await connect(server.port, server.token);
		expect((await reload(client)).items[0]?.tools).toBe(1);
		const seen: string[][] = [];
		const requests: string[] = [];
		let childId: string | undefined;
		let replies = 0;
		/** 让同一个子对话先后执行两次完全相同的任务，父对话只负责派发和接收。 */
		function respond(context: TranscriptContext) {
			requests.push(JSON.stringify(context.messages));
			const last = context.messages.findLast((message) => message.role !== "system")!;
			if (last.role === "toolResult") return fauxAssistantMessage("任务已处理");
			const text = messageText(last);
			if (text.includes("［子 agent")) {
				replies++;
				return fauxAssistantMessage("收到回复");
			}
			if (text.endsWith("查询目录")) {
				seen.push(current(context));
				return calls([LOOKUP, {}], [POST, {}]);
			}
			return calls([
				"subagent",
				childId === undefined
					? { action: "spawn", task: "查询目录" }
					: { action: "send", id: childId, message: "查询目录" },
			]);
		}
		faux.setResponses(Array.from({ length: 14 }, () => respond));
		await ask(server.daily, "派发");
		await vi.waitFor(() => expect(replies).toBe(1), { timeout: 5000 });
		await server.daily.waitForIdle(ctx);
		const first = (await results(server.daily))[0]!;
		childId = first.details?.id as string;
		const child = await server.harness.conversation(first.details?.conversationId as ConversationId, ctx);
		expect(child).toBeDefined();
		await configure(dir, site.url, ["post"]);
		expect((await reload(client)).items[0]?.tools).toBe(1);
		await ask(server.daily, "再次派发");
		await vi.waitFor(() => expect(replies).toBe(2), { timeout: 5000 });
		await server.daily.waitForIdle(ctx);
		expect(seen).toEqual([[LOOKUP], [POST]]);
		const found = await results(child!);
		expect(found.map((item) => item.isError)).toEqual([false, true, true, false]);
		expect(found[0]?.text).toBe(`${MCP_CONTENT_NOTICE}示例结果`);
		expect(site.calls().map((call) => call?.name)).toEqual(["lookup", "post"]);
		expect(
			JSON.stringify([requests, logs, client.messages, await entries(child!), await entries(server.daily)]),
		).not.toContain(SECRET);
	}, 15000);

	it("同一个周期任务在每次到点时使用当前白名单，撤权后查不到也调不到旧工具", async () => {
		const dir = await tempDataDir();
		const site = await catalog();
		await configure(dir, site.url, ["lookup"]);
		const t0 = Date.UTC(2026, 11, 13, 10);
		const clock = new FakeClock(t0);
		const { server, faux } = await start(dir, {}, undefined, clock.options);
		const client = await connect(server.port, server.token);
		expect((await reload(client)).items[0]?.tools).toBe(1);
		const seen: string[][] = [];
		/** 定时唤醒后故意连同未开放的工具一起调用。 */
		function tick(context: TranscriptContext) {
			seen.push(current(context));
			return calls([LOOKUP, {}], [POST, {}]);
		}
		faux.setResponses([
			calls(["schedule", { action: "create", cron: "* * * * *", content: "检查目录" }]),
			fauxAssistantMessage("已安排"),
			tick,
			fauxAssistantMessage("第一次"),
			tick,
			fauxAssistantMessage("第二次"),
		]);
		await ask(server.daily, "安排检查");
		const label = (await results(server.daily))[0]!.details?.id as string;
		const id = Number(label.slice(1)) as TaskId;
		for (const minute of [1, 2]) {
			await vi.waitFor(async () => expect((await server.harness.getTask(id, ctx))?.state.status).toBe("sleeping"));
			if (minute === 2) {
				await configure(dir, site.url, []);
				expect((await reload(client)).items[0]).toMatchObject({ connected: true, tools: 0 });
			}
			await clock.advanceTo(t0 + minute * 60_000);
			await vi.waitFor(async () => expect(await results(server.daily)).toHaveLength(1 + 2 * minute), {
				timeout: 5000,
			});
			await server.daily.waitForIdle(ctx);
		}
		expect(seen).toEqual([[LOOKUP], []]);
		expect((await results(server.daily)).slice(1).map((item) => item.isError)).toEqual([false, true, true, true]);
		expect(site.calls().map((call) => call?.name)).toEqual(["lookup"]);
	}, 15000);
});

describe("MCP 后端的启动、恢复和关闭", () => {
	it("stdio 进程断线后用原配置重连，失败诊断和重载结果不带凭据、命令参数或标准错误", async () => {
		const dir = await tempDataDir();
		const script = fileURLToPath(new URL("./fixtures/stdio-mcp.mjs", import.meta.url));
		const env = { TGA_EXAMPLE_A: "FICTIONAL_B11_ONLY" };
		const hidden = "fictional-b11-command-option";
		const local = { command: process.execPath, args: [script, "normal"], env, enabledTools: ["lookup", "quit"] };
		const broken = { command: "tga-example-missing-process", args: [hidden], env };
		await writeFile(join(dir, "mcp.json"), JSON.stringify({ mcpServers: { local, broken } }));
		const { server, logs, faux } = await start(dir);
		const client = await connect(server.port, server.token);
		const first = await reload(client);
		expect(first.items.map((item) => item.connected)).toEqual([true, false]);
		expect(first.items[1]?.problems[0]).toContain("检查本机启动命令");
		const messages: string[] = [];
		faux.setResponses([
			calls(["mcp__local__lookup", {}], ["mcp__local__quit", {}]),
			(context) => {
				messages.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("进程退出");
			},
			calls(["mcp__local__lookup", {}]),
			(context) => {
				messages.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("重连成功");
			},
		]);
		await ask(server.daily, "查一次并退出");
		expect((await server.daily.agent(ctx)).tools.filter((t) => t.name.startsWith("mcp__"))).toHaveLength(0);
		expect(await reload(client)).toEqual(first);
		await ask(server.daily, "再次查询");
		const found = await results(server.daily);
		expect(found.map((item) => item.isError)).toEqual([false, true, false]);
		for (const index of [0, 2]) {
			const reply = JSON.parse(found[index]!.text.slice(MCP_CONTENT_NOTICE.length));
			expect(reply).toMatchObject({ credential: "A", calls: ["lookup"] });
		}
		const visible = JSON.stringify([messages, logs, client.messages, await entries(server.daily)]);
		for (const value of [env.TGA_EXAMPLE_A, hidden, "虚构诊断", broken.command, "stdio-mcp.mjs"])
			expect(visible).not.toContain(value);
	}, 15000);

	it("端口冲突时没有发起任何 MCP 连接，失败后的数据目录可立即重新打开", async () => {
		const site = await catalog();
		const dir = await tempDataDir();
		await configure(dir, site.url, ["lookup"]);
		const load = vi.spyOn(McpServices.prototype, "reload");
		const close = vi.spyOn(McpServices.prototype, "close");
		try {
			await expect(
				startServer({ dataDir: dir, port: Number(new URL(site.url).port), models: fauxModels() }),
			).rejects.toThrow("已被占用");
			expect(load).not.toHaveBeenCalled();
			expect(close).toHaveBeenCalledTimes(1);
			expect(site.requests).toEqual([]);
		} finally {
			load.mockRestore();
			close.mockRestore();
		}
		const { server } = await start(dir);
		const client = await connect(server.port, server.token);
		expect((await reload(client)).items[0]?.connected).toBe(true);
	});

	it("服务已经收到写操作后后端进程退出，重启只报告中断，用户新请求仍能执行", async () => {
		const dir = await tempDataDir();
		const site = await fakeMcp(({ method }) => (method === "tools/list" ? { result: { tools } } : undefined));
		await configure(dir, site.url, ["post"]);
		const token = "example-lifecycle-client";
		await writeFile(join(dir, "token"), token);
		const first = await spawnServer(dir, { mcpTool: POST });
		onTestFinished(() => killChild(first.child));
		expect(first.port).toBeDefined();
		const client = await connect(first.port!, token);
		expect((await reload(client)).items[0]?.tools).toBe(1);
		// #1 是 Router，没有 MCP 工具：新建一个 worker 在里面提交。
		const workerId = (await createWorker(client)) as ConversationId;
		expect(
			await client.request({ type: "submit", conversationId: workerId, requestId: "publish", text: "提交一次" }),
		).toMatchObject({ ok: true });
		await vi.waitFor(() => expect(site.calls()).toHaveLength(1), { timeout: 5000 });
		await killChild(first.child);
		await client.closed;

		const models = fauxModels();
		const seen: string[] = [];
		models.faux.setResponses([
			(context) => {
				seen.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("无法确认操作结果");
			},
			fauxAssistantMessage("正常"),
		]);
		const server = await startServer({ dataDir: dir, port: 0, models, log: () => {} });
		onTestFinished(() => server.close());
		await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 5000 });
		const worker = await server.harness.conversation(workerId, ctx);
		if (worker === undefined) throw new Error(`重启以后找不到对话 ${workerId}`);
		await worker.waitForIdle(ctx);
		expect(seen[0]).toContain("was interrupted");
		expect(seen[0]).not.toContain(SECRET);
		expect(await results(worker)).toEqual([
			expect.objectContaining({ toolName: POST, isError: true, text: expect.stringContaining("was interrupted") }),
		]);
		const second = await connect(server.port, server.token);
		expect((await reload(second)).items[0]).toMatchObject({ connected: true, tools: 1 });
		await ask(worker, "你好");
		expect(site.calls().map((call) => call?.name)).toEqual(["post"]);
	}, 25000);

	it("多次刷新、换凭据和清空后，注册表只有当前工具，每个会话都只关闭一次", async () => {
		const site = await catalog();
		const dir = await tempDataDir();
		const registry = createRegistry();
		const mcp = new McpServices(dir, registry, () => {});
		onTestFinished(() => mcp.close());
		for (let i = 0; i < 6; i++) {
			const value = SECRET + i;
			await configure(dir, site.url, ["lookup"], value);
			for (let j = 0; j < 3; j++) expect((await mcp.reload()).items[0]?.tools).toBe(1);
			const list = registry.snapshot().tools();
			expect(list.map((t) => t.tool.name)).toEqual([LOOKUP]);
			await list[0]!.tool.execute({}, undefined as never, ctx);
			expect(site.requests.at(-1)?.headers.authorization).toBe(value);
			if (i % 2 === 1) {
				await writeFile(join(dir, "mcp.json"), '{"mcpServers":{}}');
				expect(await mcp.reload()).toEqual({ items: [] });
				expect(registry.snapshot().tools()).toHaveLength(0);
			}
		}
		await mcp.close();
		expect(site.requests.filter((r) => r.method === "tools/list")).toHaveLength(18);
		for (const method of ["initialize", "tools/call", "DELETE"]) {
			expect(site.requests.filter((r) => r.method === method).map((r) => r.headers.authorization)).toEqual(
				Array.from({ length: 6 }, (_, i) => SECRET + i),
			);
		}
	});

	it("关停时，已经受理的慢重载和排队重载都不能报告成功", async () => {
		const dir = await tempDataDir();
		const slow = await fakeMcp(() => undefined);
		const { server } = await start(dir);
		const first = await connect(server.port, server.token);
		const second = await connect(server.port, server.token);
		// 先等启动时的读取结束，无配置时仍应正常返回空清单。
		expect(await reload(first)).toEqual({ items: [] });
		await configure(dir, slow.url, ["lookup"]);
		const loading = first.request({ type: "mcp" });
		await vi.waitFor(() => expect(slow.requests.some((r) => r.method === "tools/list")).toBe(true));
		const queued = second.request({ type: "mcp" });
		// 同一连接的下一条消息已经得到回应，说明前一条已进网关，无需靠延时猜测顺序。
		expect(await second.request({ type: "list" })).toMatchObject({ ok: true });
		await server.close();
		const unavailable = { ok: false, error: { code: "unavailable", message: "后端正在关闭" } };
		expect(await Promise.all([loading, queued])).toMatchObject([unavailable, unavailable]);
		expect(slow.requests.filter((r) => r.method === "initialize")).toHaveLength(1);
		expect(slow.requests.filter((r) => r.method === "DELETE")).toHaveLength(1);
	});

	it("关闭后端时一并中止已撤下的旧调用和新连接的发现，排队的重载不能再启动服务", async () => {
		const pending = await fakeMcp(({ method }) => (method === "tools/list" ? { result: { tools } } : undefined));
		const slow = await fakeMcp(() => undefined);
		const dir = await tempDataDir();
		await configure(dir, pending.url, ["post"]);
		const registry = createRegistry();
		const mcp = new McpServices(dir, registry, () => {});
		onTestFinished(() => mcp.close());
		await mcp.reload();
		const result = registry
			.snapshot()
			.tools()[0]!
			.tool.execute({}, undefined as never, ctx);
		const ended = expect(result).rejects.toThrow("连接已关闭");
		await vi.waitFor(() => expect(pending.calls()).toHaveLength(1));
		await configure(dir, slow.url, ["lookup"]);
		const loading = mcp.reload();
		await vi.waitFor(() => expect(slow.requests.some((r) => r.method === "tools/list")).toBe(true));
		const queued = mcp.reload();
		await mcp.close();
		await Promise.all([ended, loading, queued]);
		for (const site of [pending, slow]) {
			expect(site.requests.filter((r) => r.method === "initialize")).toHaveLength(1);
			expect(site.requests.filter((r) => r.method === "DELETE")).toHaveLength(1);
		}
		expect(registry.snapshot().tools()).toHaveLength(0);
	});
});
