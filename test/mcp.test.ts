// 用真实的 pi-mcp 连接本地虚构服务，既看模型收到的内容，也看实际发到服务的调用。
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { type Conversation, createRegistry } from "@earendil-works/pi-durable";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { MCP_CONTENT_NOTICE } from "../src/server/extension.ts";
import { readMcpConfig } from "../src/server/mcp/config.ts";
import { McpServices } from "../src/server/mcp/services.ts";
import { fakeMcp } from "./fixtures/fake-mcp.ts";
import { ask, entries, results, tempDataDir } from "./fixtures/memory-server.ts";
import { startTestServer } from "./fixtures/test-server.ts";

const SECRET = "FICTIONAL_B11_ONLY";
const forecast = {
	name: "forecast",
	description: "Example forecast",
	inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
};
const subscribe = { name: "subscribe", inputSchema: { type: "object" } };

/** 测试只在新建的临时数据目录里写这一份 JSON。 */
function config(mcpServers: Record<string, unknown>) {
	return (dir: string) => writeFile(join(dir, "mcp.json"), JSON.stringify({ mcpServers }));
}

/** 生成一次模型调用。 */
function call(name: string, args: Record<string, string> = {}) {
	return fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
}

/** 发现工具在监听后进行，等指定数量的工具真正进入对话。 */
async function offered(conversation: Conversation, count: number) {
	return vi.waitFor(
		async () => {
			const tools = (await conversation.agent(BACKGROUND_CONTEXT)).tools.filter((tool) =>
				tool.name.startsWith("mcp__"),
			);
			expect(tools).toHaveLength(count);
			return tools;
		},
		{ timeout: 5000 },
	);
}

describe("HTTP MCP 配置和发现", () => {
	it("配置是可选的，坏文件、错误字段和非法地址只报告位置和原因", async () => {
		const dir = await tempDataDir();
		expect(await readMcpConfig(dir)).toEqual({ ok: true, value: {} });
		for (const raw of [
			`{"mcpServers": "${SECRET}" xx}`,
			JSON.stringify({ mcpServers: { bad: { type: "http", url: SECRET } } }),
			JSON.stringify({
				mcpServers: { bad: { type: "http", url: "https://example.com", headers: { key: `${SECRET}\nextra` } } },
			}),
			JSON.stringify({ mcpServers: { bad: { type: "http", url: "https://example.com", enabledTools: SECRET } } }),
			JSON.stringify({ mcpServers: { bad: { type: "http", url: "https://example.com", enabledTool: [SECRET] } } }),
		]) {
			await writeFile(join(dir, "mcp.json"), raw);
			const checked = await readMcpConfig(dir);
			expect(checked.ok).toBe(false);
			expect(JSON.stringify(checked)).not.toContain(SECRET);
		}
	});

	it("某一服务的白名单字段拼错时整份文件不生效，后端仍可聊天", async () => {
		const weather = await fakeMcp(() => ({ result: { tools: [forecast] } }));
		const common = { type: "http", url: weather.url, headers: { Authorization: SECRET } };
		const { server, faux, logs } = await startTestServer({
			prepare: config({ good: common, bad: { ...common, enabledTool: ["forecast"] } }),
		});
		await vi.waitFor(() => expect(logs.join("\n")).toContain("mcp.json 有问题"));
		expect(logs.join("\n")).not.toContain(SECRET);
		await offered(server.root, 0);
		faux.setResponses([fauxAssistantMessage("你好")]);
		await ask(server.root, "你好");
		expect(weather.requests).toHaveLength(0);
	});

	it("四种白名单、同名工具和分页，未开放的工具与错误参数都不会发出去", async () => {
		const weather = await fakeMcp(({ method, params, headers }) => {
			if (method === "tools/list")
				return {
					result: params?.cursor === "page2" ? { tools: [forecast] } : { tools: [subscribe], nextCursor: "page2" },
				};
			return { result: { content: [{ type: "text", text: `${headers["x-example"]} 明天晴` }] } };
		});
		const common = { type: "http", url: weather.url, headers: { Authorization: `Bearer ${SECRET}` } };
		const { server, faux, logs } = await startTestServer({
			prepare: config({
				all: { ...common, headers: { ...common.headers, "x-example": "A" } },
				only: { ...common, headers: { ...common.headers, "x-example": "B" }, enabledTools: ["forecast"] },
				none: { ...common, enabledTools: [] },
				mixed: { ...common, enabledTools: ["forecast", "unknown"] },
				wrong: { ...common, enabledTools: ["never"] },
			}),
		});
		const tools = await offered(server.root, 4);
		await vi.waitFor(() => {
			expect(logs.join("\n")).toContain("未找到工具 never");
			expect(logs.join("\n")).toContain("未找到工具 unknown");
			expect(weather.requests.filter((r) => r.method === "tools/list" && r.params?.cursor === "page2")).toHaveLength(
				5,
			);
		});
		expect(tools.map((t) => t.name)).toEqual([
			"mcp__all__subscribe",
			"mcp__all__forecast",
			"mcp__only__forecast",
			"mcp__mixed__forecast",
		]);
		expect(tools.every((tool) => tool.replay !== "safe")).toBe(true);
		expect(tools.every((tool) => tool.executionMode === "sequential")).toBe(true);
		const requests: string[] = [];
		faux.setResponses([
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return call("mcp__only__forecast", { city: "示例城" });
			},
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return call("mcp__all__forecast", { city: "示例城" });
			},
			call("mcp__only__subscribe"),
			call("mcp__none__forecast", { city: "示例城" }),
			call("mcp__wrong__subscribe"),
			call("mcp__only__forecast"),
			fauxAssistantMessage("查完了"),
		]);
		await ask(server.root, "明天带伞吗");
		expect(requests[0]).toContain("mcp__only__forecast");
		expect(requests[0]).not.toContain("mcp__only__subscribe");
		expect(requests[1]).toContain(MCP_CONTENT_NOTICE);
		expect(weather.calls()).toEqual(Array(2).fill({ name: "forecast", arguments: { city: "示例城" } }));
		const found = await results(server.root);
		expect(found.map((r) => r.isError)).toEqual([false, false, true, true, true, true]);
		expect(found[0]?.text).toBe(`${MCP_CONTENT_NOTICE}B 明天晴`);
		expect(found[1]?.text).toBe(`${MCP_CONTENT_NOTICE}A 明天晴`);
		for (const denied of found.slice(2)) expect(denied.text).not.toContain("[外部内容]");
		expect(JSON.stringify([logs, requests, await entries(server.root)])).not.toContain(SECRET);
		await server.close();
		expect(weather.requests.filter((r) => r.method === "DELETE")).toHaveLength(5);
		expect(weather.requests.every((r) => r.headers.authorization === `Bearer ${SECRET}`)).toBe(true);
	});

	it("改名和截短不混用原名，结构化结果、外部错误、协议错误和超长结果分别处理", async () => {
		const long = "catalog".repeat(12);
		const names = ["a.b", "a_b", `${long}1`, `${long}2`];
		const site = await fakeMcp(({ method, params }) => {
			if (method === "tools/list")
				return { result: { tools: names.map((name) => ({ name, inputSchema: { type: "object" } })) } };
			if (params?.name === "a.b") return { result: { structuredContent: { value: 12 } } };
			if (params?.name === "a_b")
				return { result: { isError: true, content: [{ type: "text", text: "找不到商品\n请重试" }] } };
			if (params?.name === `${long}1`) return { error: { code: -32602, message: SECRET } };
			return { result: { content: [{ type: "text", text: `${"长".repeat(21000)}不应看到的结尾` }] } };
		});
		const { server, faux, logs } = await startTestServer({
			prepare: config({ catalog: { type: "http", url: site.url } }),
		});
		const tools = await offered(server.root, names.length);
		expect(new Set(tools.map((t) => t.name)).size).toBe(4);
		for (const tool of tools) expect(tool.name).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
		faux.setResponses([...tools.map((t) => call(t.name)), fauxAssistantMessage("完成")]);
		await ask(server.root, "查看目录");
		expect(site.calls().map((c) => c?.name)).toEqual(names);
		const found = await results(server.root);
		expect(found[0]?.text).toContain('"value": 12');
		expect(found[1]).toMatchObject({ isError: true, details: { mcpPreview: "找不到商品…" } });
		expect(found[1]?.text).toContain(`${MCP_CONTENT_NOTICE}找不到商品`);
		expect(found[2]?.text).toContain("-32602");
		expect(found[2]?.text).not.toContain(MCP_CONTENT_NOTICE);
		expect(found[3]?.text.startsWith(MCP_CONTENT_NOTICE)).toBe(true);
		expect(found[3]?.text).not.toContain("不应看到的结尾");
		expect(JSON.stringify([logs, await entries(server.root)])).not.toContain(SECRET);
	});

	it("工具名重复时不发布该服务，损坏的参数表和结果不会污染其他调用", async () => {
		const duplicate = await fakeMcp(() => ({ result: { tools: [forecast, forecast] } }));
		const site = await fakeMcp(({ method, params }) => {
			if (method === "tools/list") {
				const broken = { name: "broken", inputSchema: { type: "object", properties: [] } };
				return { result: { tools: [broken, subscribe, forecast] } };
			}
			const content =
				params?.name === "subscribe"
					? [
							{ type: "text", text: SECRET },
							{ type: "image", data: null },
						]
					: [{ type: "text", text: "明天晴" }];
			return { result: { content } };
		});
		const { server, faux, logs } = await startTestServer({
			prepare: config({ duplicate: { type: "http", url: duplicate.url }, site: { type: "http", url: site.url } }),
		});
		await vi.waitFor(() => expect(logs.join("\n")).toContain("工具原名重复"));
		const tools = await offered(server.root, 2);
		expect(tools.map((tool) => tool.name)).toEqual(["mcp__site__subscribe", "mcp__site__forecast"]);
		expect(logs.join("\n")).toContain("参数结构无效");
		faux.setResponses([
			call("mcp__site__subscribe"),
			call("mcp__site__forecast", { city: "示例城" }),
			fauxAssistantMessage("完成"),
		]);
		await ask(server.root, "查天气");
		const found = await results(server.root);
		expect(found.map((r) => r.isError)).toEqual([true, false]);
		expect(found[0]?.text).not.toContain(MCP_CONTENT_NOTICE);
		expect(found[1]?.text).toContain("明天晴");
		expect(JSON.stringify([logs, await entries(server.root)])).not.toContain(SECRET);
	});

	it("慢服务、错误回应和禁止的跳转不影响健康服务及聊天，关闭时终止未完成的发现", async () => {
		const redirectTarget = await fakeMcp(() => ({ result: { tools: [] } }));
		const redirect = await fakeMcp(() => ({ status: 307, redirect: redirectTarget.url }));
		const bad = await fakeMcp(() => ({ status: 403, result: SECRET }));
		const slow = await fakeMcp(() => undefined);
		const good = await fakeMcp(() => ({ result: { tools: [forecast] } }));
		const { server, faux, logs } = await startTestServer({
			prepare: config({
				good: { type: "http", url: good.url },
				redirect: { type: "http", url: redirect.url, headers: { "X-Example-Key": SECRET } },
				bad: { type: "http", url: bad.url },
				slow: { type: "http", url: slow.url },
			}),
		});
		await offered(server.root, 1);
		await vi.waitFor(() => {
			expect(logs.join("\n")).toContain("HTTP 403");
			expect(logs.join("\n")).toContain("MCP redirect");
			expect(slow.requests.some((r) => r.method === "tools/list")).toBe(true);
		});
		expect(redirectTarget.requests).toHaveLength(0);
		expect(logs.join("\n")).not.toContain(SECRET);
		faux.setResponses([fauxAssistantMessage("你好")]);
		await ask(server.root, "你好");
		await server.close();
		expect(slow.requests.at(-1)?.method).toBe("DELETE");
	});

	it("主动中止一次调用时通知服务，同一连接上的其他工具仍可用", async () => {
		const site = await fakeMcp(({ method, params }) => {
			if (method === "tools/list") return { result: { tools: [forecast, subscribe] } };
			if (params?.name === "subscribe") return undefined;
			return { result: { content: [{ type: "text", text: "明天晴" }] } };
		});
		const dir = await tempDataDir();
		await config({ weather: { type: "http", url: site.url } })(dir);
		const registry = createRegistry();
		const mcp = new McpServices(() => {});
		onTestFinished(() => mcp.close());
		await mcp.start(dir, registry);
		const [lookup, pending] = registry.snapshot().tools();
		const controller = new AbortController();
		const context = withAbortSignal(controller.signal, BACKGROUND_CONTEXT);
		const response = pending!.tool.execute({}, undefined as never, context);
		await vi.waitFor(() => expect(site.calls()).toHaveLength(1));
		controller.abort();
		await expect(response).rejects.toThrow("已中止");
		await vi.waitFor(() => expect(site.requests.some((r) => r.method === "notifications/cancelled")).toBe(true));
		await expect(
			lookup!.tool.execute({ city: "示例城" }, undefined as never, BACKGROUND_CONTEXT),
		).resolves.toMatchObject({ details: { mcpPreview: "明天晴" } });
		expect(site.requests.filter((r) => r.method === "initialize")).toHaveLength(1);
	});

	it("发现超时不发布半份清单，调用超时关闭底层请求且不重发", async () => {
		const slow = await fakeMcp(({ params }) =>
			params?.cursor ? undefined : { result: { tools: [forecast], nextCursor: "more" } },
		);
		const good = await fakeMcp(({ method }) =>
			method === "tools/list" ? { result: { tools: [subscribe] } } : undefined,
		);
		const dir = await tempDataDir();
		await config({ slow: { type: "http", url: slow.url }, good: { type: "http", url: good.url } })(dir);
		const registry = createRegistry();
		const logs: string[] = [];
		const mcp = new McpServices((line) => logs.push(line), 500);
		onTestFinished(() => mcp.close());
		await mcp.start(dir, registry);
		expect(logs.join("\n")).toContain("超时");
		const offered = registry.snapshot().tools();
		expect(offered.map((t) => t.tool.name)).toEqual(["mcp__good__subscribe"]);
		await expect(offered[0]!.tool.execute({}, undefined as never, BACKGROUND_CONTEXT)).rejects.toThrow("超时");
		await vi.waitFor(() => {
			expect(good.interrupted).toEqual(["tools/call"]);
			expect(good.requests.some((request) => request.method === "notifications/cancelled")).toBe(true);
		});
		expect(good.calls()).toHaveLength(1);
	});
});
