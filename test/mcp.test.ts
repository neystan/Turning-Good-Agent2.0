// 用真实的 pi-mcp 连接本地虚构服务，既看模型收到的内容，也看实际发到服务的调用。
import { execFile } from "node:child_process";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { type Conversation, createRegistry } from "@earendil-works/pi-durable";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { MCP_CONTENT_NOTICE } from "../src/server/extension.ts";
import { readMcpConfig } from "../src/server/mcp/config.ts";
import { McpServices } from "../src/server/mcp/services.ts";
import { stdioTransport } from "../src/server/mcp/stdio.ts";
import { fakeMcp, reload } from "./fixtures/fake-mcp.ts";
import { ask, entries, newConversation, results, tempDataDir } from "./fixtures/memory-server.ts";
import { createSandbox } from "./fixtures/sandbox.ts";
import { startTestServer } from "./fixtures/test-server.ts";

const SECRET = "FICTIONAL_B11_ONLY";
const SCRIPT = fileURLToPath(new URL("./fixtures/stdio-mcp.mjs", import.meta.url));
const SAMPLE_ARGS = ["空 格", "x=$HOME", "a&b", "", "--flag"];
const run = promisify(execFile);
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
			JSON.stringify({ mcpServers: { bad: { type: "http", url: `https://example:${SECRET}@example.com/mcp` } } }),
			JSON.stringify({ mcpServers: { "bad\nname": { type: "http", url: "https://example.com" } } }),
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
		await offered(server.daily, 0);
		faux.setResponses([fauxAssistantMessage("你好")]);
		await ask(server.daily, "你好");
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
		const tools = await offered(server.daily, 4);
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
		await ask(server.daily, "明天带伞吗");
		expect(requests[0]).toContain("mcp__only__forecast");
		expect(requests[0]).not.toContain("mcp__only__subscribe");
		expect(requests[1]).toContain(MCP_CONTENT_NOTICE);
		expect(weather.calls()).toEqual(Array(2).fill({ name: "forecast", arguments: { city: "示例城" } }));
		const found = await results(server.daily);
		expect(found.map((r) => r.isError)).toEqual([false, false, true, true, true, true]);
		expect(found[0]?.text).toBe(`${MCP_CONTENT_NOTICE}B 明天晴`);
		expect(found[1]?.text).toBe(`${MCP_CONTENT_NOTICE}A 明天晴`);
		for (const denied of found.slice(2)) expect(denied.text).not.toContain("[外部内容]");
		expect(JSON.stringify([logs, requests, await entries(server.daily)])).not.toContain(SECRET);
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
		const tools = await offered(server.daily, names.length);
		expect(new Set(tools.map((t) => t.name)).size).toBe(4);
		for (const tool of tools) expect(tool.name).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
		faux.setResponses([...tools.map((t) => call(t.name)), fauxAssistantMessage("完成")]);
		await ask(server.daily, "查看目录");
		expect(site.calls().map((c) => c?.name)).toEqual(names);
		const found = await results(server.daily);
		expect(found[0]?.text).toContain('"value": 12');
		expect(found[1]).toMatchObject({ isError: true, details: { mcpPreview: "找不到商品…" } });
		expect(found[1]?.text).toContain(`${MCP_CONTENT_NOTICE}找不到商品`);
		expect(found[2]?.text).toContain("-32602");
		expect(found[2]?.text).not.toContain(MCP_CONTENT_NOTICE);
		expect(found[3]?.text.startsWith(MCP_CONTENT_NOTICE)).toBe(true);
		expect(found[3]?.text).not.toContain("不应看到的结尾");
		expect(JSON.stringify([logs, await entries(server.daily)])).not.toContain(SECRET);
	});

	it("改名和截短后若与另一个原名冲突，撤下整个服务的工具，其他服务不变", async () => {
		const offeredNames = ["a.b"];
		const site = await fakeMcp(() => ({ result: { tools: offeredNames.map((name) => ({ ...subscribe, name })) } }));
		const good = await fakeMcp(() => ({ result: { tools: [forecast] } }));
		const { server, connect } = await startTestServer({
			prepare: config({
				catalog: { type: "http", url: site.url },
				weather: { type: "http", url: good.url },
			}),
		});
		const client = await connect();
		const [original] = await offered(server.daily, 2);
		// 从实际清单取适配后的名字，不依赖摘要算法或截短长度。
		offeredNames.push(original!.name.slice("mcp__catalog__".length));
		const reloaded = await reload(client);
		expect(reloaded.items[0]).toMatchObject({ connected: true, tools: 0, problems: ["工具名冲突，未启用该服务"] });
		expect((await offered(server.daily, 1))[0]!.name).toBe("mcp__weather__forecast");
		await expect(original!.execute({}, undefined as never, BACKGROUND_CONTEXT)).rejects.toThrow("连接已关闭");
		expect(site.calls()).toHaveLength(0);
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
		const tools = await offered(server.daily, 2);
		expect(tools.map((tool) => tool.name)).toEqual(["mcp__site__subscribe", "mcp__site__forecast"]);
		expect(logs.join("\n")).toContain("参数结构无效");
		faux.setResponses([
			call("mcp__site__subscribe"),
			call("mcp__site__forecast", { city: "示例城" }),
			fauxAssistantMessage("完成"),
		]);
		await ask(server.daily, "查天气");
		const found = await results(server.daily);
		expect(found.map((r) => r.isError)).toEqual([true, false]);
		expect(found[0]?.text).not.toContain(MCP_CONTENT_NOTICE);
		expect(found[1]?.text).toContain("明天晴");
		expect(JSON.stringify([logs, await entries(server.daily)])).not.toContain(SECRET);
	});

	it("清单里有一项不合协议（inputSchema 是 null）：整份清单作废，这个服务不开放任何工具；别的服务照常", async () => {
		// 和上一条对照：那里的 broken 合协议、只是参数表不合规，只跳过它一个。
		const invalid = { name: "broken", inputSchema: null };
		const page = await fakeMcp(() => ({ result: { tools: [invalid, subscribe, forecast] } }));
		const good = await fakeMcp(() => ({ result: { tools: [forecast] } }));
		const { server, connect, logs } = await startTestServer({
			prepare: config({
				// 不合协议的那一项没开放也一样：pi-mcp 在返回清单之前就拒绝了整页。
				catalog: { type: "http", url: page.url, enabledTools: ["forecast"] },
				weather: { type: "http", url: good.url },
			}),
		});
		const client = await connect();
		expect((await offered(server.daily, 1)).map((tool) => tool.name)).toEqual(["mcp__weather__forecast"]);
		const reloaded = await reload(client);
		expect(reloaded.items).toMatchObject([
			{ name: "catalog", connected: false, tools: 0, problems: [expect.stringMatching(/^MCP 协议错误（-?\d+）$/)] },
			{ name: "weather", connected: true, tools: 1, problems: [] },
		]);
		expect(logs.join("\n")).not.toContain("已跳过该工具");
		expect(page.calls()).toHaveLength(0);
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
		await offered(server.daily, 1);
		await vi.waitFor(() => {
			expect(logs.join("\n")).toContain("HTTP 403");
			expect(logs.join("\n")).toContain("MCP redirect");
			expect(slow.requests.some((r) => r.method === "tools/list")).toBe(true);
		});
		expect(redirectTarget.requests).toHaveLength(0);
		expect(logs.join("\n")).not.toContain(SECRET);
		faux.setResponses([fauxAssistantMessage("你好")]);
		await ask(server.daily, "你好");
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
		const mcp = new McpServices(dir, registry, () => {});
		onTestFinished(() => mcp.close());
		await mcp.reload();
		const [lookup, pending] = registry.snapshot().tools();
		const controller = new AbortController();
		const context = withAbortSignal(controller.signal, BACKGROUND_CONTEXT);
		const response = pending!.tool.execute({}, undefined as never, context);
		await vi.waitFor(() => expect(site.calls()).toHaveLength(1));
		controller.abort();
		await expect(response).rejects.toThrow("已中止");
		await vi.waitFor(() => expect(site.requests.some((r) => r.method === "notifications/cancelled")).toBe(true));
		// 已经中止的上下文不能再发请求。只检查最终报错会把延迟发生的超时误当作主动中止。
		await expect(lookup!.tool.execute({ city: "示例城" }, undefined as never, context)).rejects.toThrow("已中止");
		expect(site.calls()).toHaveLength(1);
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
		const mcp = new McpServices(dir, registry, (line) => logs.push(line), { timeoutMs: 500 });
		onTestFinished(() => mcp.close());
		await mcp.reload();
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

describe("所有对话共用的 MCP 重载", () => {
	it("复用正常连接时仍刷新清单，坏配置不动旧权限，重连失败不恢复已经撤下的工具", async () => {
		let tools: (typeof subscribe)[] = [forecast];
		const site = await fakeMcp(() => ({ result: { tools } }));
		let unavailable = true;
		const replacement = await fakeMcp(() =>
			unavailable ? { status: 403, error: { code: 403, message: SECRET } } : { result: { tools: [subscribe] } },
		);
		const weather = { type: "http", url: site.url, headers: { Authorization: SECRET } };
		const { server, logs, dataDir, connect } = await startTestServer({ prepare: config({ weather }) });
		const client = await connect();
		const [before] = await offered(server.daily, 1);
		const status = { name: "weather", type: "http", connected: true, tools: 1, problems: [] };
		tools = [subscribe];
		await config({ weather: { headers: weather.headers, url: site.url, type: "http" } })(dataDir);
		expect(await reload(client)).toEqual({ items: [status] });
		expect((await offered(server.daily, 1))[0]!.name).toBe("mcp__weather__subscribe");
		await expect(before!.execute({ city: "示例城" }, undefined as never, BACKGROUND_CONTEXT)).rejects.toThrow(
			"连接已关闭",
		);
		expect(site.calls()).toHaveLength(0);
		expect(site.requests.filter((r) => r.method === "initialize")).toHaveLength(1);
		expect(site.requests.filter((r) => r.method === "tools/list")).toHaveLength(2);

		await writeFile(join(dataDir, "mcp.json"), `{"mcpServers":"${SECRET}"`);
		const invalid = await reload(client);
		expect(invalid.items).toEqual([status]);
		expect(invalid.problems?.length).toBeGreaterThan(0);
		await config({ weather: { ...weather, enabledTool: [] } })(dataDir);
		const typo = await reload(client);
		expect(typo.items).toEqual([status]);
		expect(typo.problems?.length).toBeGreaterThan(0);
		expect(site.requests.filter((r) => r.method === "tools/list")).toHaveLength(2);
		expect((await offered(server.daily, 1))[0]!.name).toBe("mcp__weather__subscribe");

		await config({ weather: { ...weather, url: replacement.url, enabledTools: ["subscribe", "typo"] } })(dataDir);
		const failed = await reload(client);
		expect(failed).toEqual({
			items: [{ ...status, connected: false, tools: 0, problems: ["MCP 服务返回 HTTP 403"] }],
		});
		expect(site.requests.at(-1)?.method).toBe("DELETE");
		await offered(server.daily, 0);
		unavailable = false;
		expect(await reload(client)).toEqual({ items: [{ ...status, problems: ["未找到工具 typo"] }] });
		expect(replacement.requests.filter((r) => r.method === "initialize")).toHaveLength(2);
		await offered(server.daily, 1);
		expect(JSON.stringify([invalid, typo, failed, logs, client.messages])).not.toContain(SECRET);
		expect(JSON.stringify(client.messages)).not.toContain(site.url);
		expect(await entries(server.daily)).toEqual([]);
	});

	it("甲已发出的调用正常返回，乙拿旧清单调用和已取出的旧工具都不能在撤权后再发请求", async () => {
		const finish = Promise.withResolvers<void>();
		const modelReady = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const site = await fakeMcp(async ({ method }) => {
			if (method === "tools/list") return { result: { tools: [subscribe] } };
			await finish.promise;
			return { result: { content: [{ type: "text", text: "甲已订阅" }] } };
		});
		const weather = { type: "http", url: site.url };
		const { server, faux, dataDir, connect } = await startTestServer({ prepare: config({ weather }) });
		const client = await connect();
		const other = await newConversation(server);
		const [previous] = await offered(server.daily, 1);
		const name = previous!.name;
		const seen: boolean[] = [];
		faux.setResponses([
			call(name),
			async (context) => {
				seen.push(getCurrentTools(context.messages).some((tool) => tool.name === name));
				modelReady.resolve();
				await resume.promise;
				return call(name);
			},
			(context) => {
				seen.push(getCurrentTools(context.messages).some((tool) => tool.name === name));
				return fauxAssistantMessage("乙已结束");
			},
			fauxAssistantMessage("甲已结束"),
		]);
		const first = ask(server.daily, "甲订阅");
		await vi.waitFor(() => expect(site.calls()).toHaveLength(1));
		const second = ask(other, "乙订阅");
		await modelReady.promise;
		try {
			await config({ weather: { ...weather, enabledTools: [] } })(dataDir);
			expect(await reload(client)).toEqual({
				items: [{ name: "weather", type: "http", connected: true, tools: 0, problems: [] }],
			});
			await offered(server.daily, 0);
			await offered(other, 0);
			await expect(previous!.execute({}, undefined as never, BACKGROUND_CONTEXT)).rejects.toThrow("连接已关闭");
			resume.resolve();
			await second;
			expect(seen).toEqual([true, false]);
			expect((await results(other))[0]?.isError).toBe(true);
			expect(site.calls()).toHaveLength(1);
			expect(site.requests.some((r) => r.method === "DELETE")).toBe(false);
		} finally {
			resume.resolve();
			finish.resolve();
			await Promise.all([first, second]);
		}
		await vi.waitFor(() => expect(site.requests.filter((r) => r.method === "DELETE")).toHaveLength(1));
		expect((await results(server.daily))[0]?.text).toBe(`${MCP_CONTENT_NOTICE}甲已订阅`);
		const history = await entries(server.daily);
		await config({})(dataDir);
		expect(await reload(client)).toEqual({ items: [] });
		expect(site.requests.filter((r) => r.method === "DELETE")).toHaveLength(2);
		expect(await entries(server.daily)).toEqual(history);
		expect(site.calls()).toHaveLength(1);
	}, 15000);

	it("新连接还在发现时就已撤权，旧连接等最后一个调用结束后才释放", async () => {
		const finish = Promise.withResolvers<void>();
		const old = await fakeMcp(async ({ method, params }) => {
			if (method === "tools/list") return { result: { tools: [forecast, subscribe] } };
			if (params?.name === "subscribe") return undefined;
			await finish.promise;
			return { result: { content: [{ type: "text", text: "晴" }] } };
		});
		const ready = Promise.withResolvers<void>();
		const next = await fakeMcp(async () => {
			await ready.promise;
			return { result: { tools: [forecast] } };
		});
		const dir = await tempDataDir();
		const registry = createRegistry();
		const mcp = new McpServices(dir, registry, () => {});
		onTestFinished(() => mcp.close());
		await config({ weather: { type: "http", url: old.url } })(dir);
		await mcp.reload();
		const [lookup, pending] = registry.snapshot().tools();
		const controller = new AbortController();
		const answer = lookup!.tool.execute({ city: "示例城" }, undefined as never, BACKGROUND_CONTEXT);
		const cancelled = pending!.tool.execute(
			{},
			undefined as never,
			withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
		);
		await vi.waitFor(() => expect(old.calls()).toHaveLength(2));
		await config({ weather: { type: "http", url: next.url } })(dir);
		const loading = mcp.reload();
		await vi.waitFor(() => expect(next.requests.some((r) => r.method === "tools/list")).toBe(true));
		expect(registry.snapshot().tools()).toHaveLength(0);
		await expect(pending!.tool.execute({}, undefined as never, BACKGROUND_CONTEXT)).rejects.toThrow("连接已关闭");
		controller.abort();
		await expect(cancelled).rejects.toThrow("已中止");
		ready.resolve();
		expect((await loading).items[0]).toMatchObject({ connected: true, tools: 1 });
		expect(old.requests.some((r) => r.method === "DELETE")).toBe(false);
		finish.resolve();
		await expect(answer).resolves.toMatchObject({ details: { mcpPreview: "晴" } });
		await vi.waitFor(() => expect(old.requests.filter((r) => r.method === "DELETE")).toHaveLength(1));
		expect(old.calls()).toHaveLength(2);
		expect(
			registry
				.snapshot()
				.tools()
				.map((item) => item.tool.name),
		).toEqual(["mcp__weather__forecast"]);
		expect(next.calls()).toHaveLength(0);
	});

	it("会话失效时不重发原调用，撤下工具后可以用同一份配置重连", async () => {
		const site = await fakeMcp(({ method }) =>
			method === "tools/list"
				? { result: { tools: [subscribe] } }
				: { status: 404, error: { code: 404, message: SECRET } },
		);
		const { server, connect, faux, logs } = await startTestServer({
			prepare: config({ weather: { type: "http", url: site.url } }),
		});
		const client = await connect();
		await offered(server.daily, 1);
		faux.setResponses([call("mcp__weather__subscribe"), fauxAssistantMessage("完成")]);
		await ask(server.daily, "订阅");
		expect((await results(server.daily))[0]?.isError).toBe(true);
		await offered(server.daily, 0);
		expect((await reload(client)).items[0]).toMatchObject({ connected: true, tools: 1 });
		await offered(server.daily, 1);
		expect(site.requests.filter((r) => r.method === "initialize")).toHaveLength(2);
		expect(site.calls()).toHaveLength(1);
		expect(JSON.stringify([logs, client.messages, await entries(server.daily)])).not.toContain(SECRET);
	});

	it("两个客户端同时重载时依次读取，慢服务不阻塞聊天，较早的清单不会覆盖新的", async () => {
		const waiting = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const slow = await fakeMcp(async () => {
			waiting.resolve();
			await finish.promise;
			return { result: { tools: [forecast] } };
		});
		const { server, connect, dataDir, faux } = await startTestServer();
		const a = await connect();
		const b = await connect();
		expect(await reload(a)).toEqual({ items: [] });
		await config({ slow: { type: "http", url: slow.url } })(dataDir);
		const first = reload(a);
		await waiting.promise;
		await config({})(dataDir);
		const second = reload(b);
		try {
			faux.setResponses([fauxAssistantMessage("你好")]);
			await ask(server.daily, "你好");
			expect(b.messages.some((message) => message.type === "result")).toBe(false);
			await offered(server.daily, 0);
		} finally {
			finish.resolve();
		}
		expect((await first).items[0]).toMatchObject({ name: "slow", connected: true, tools: 1 });
		expect(await second).toEqual({ items: [] });
		await offered(server.daily, 0);
		expect(slow.requests.at(-1)?.method).toBe("DELETE");
	});
});

/** 假服务按原样把参数带回来，凭据只带回检查结果。 */
function readLookup(text: string) {
	expect(text.startsWith(MCP_CONTENT_NOTICE)).toBe(true);
	return JSON.parse(text.slice(MCP_CONTENT_NOTICE.length));
}

/** 系统里已经找不到这个测试进程，后端关闭后就应满足。 */
function expectExited(pid: number): void {
	expect(pid).toBeGreaterThan(0);
	expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
}

describe("stdio MCP 服务", () => {
	it("配置不变时复用同一个进程，清空后进程退出，面板不带命令、参数和环境变量", async () => {
		const catalog = {
			command: process.execPath,
			args: [SCRIPT, "normal", "示例参数"],
			env: { TGA_EXAMPLE_A: SECRET },
			enabledTools: ["lookup"],
		};
		const { server, connect, dataDir, faux } = await startTestServer({ prepare: config({ catalog }) });
		const client = await connect();
		await offered(server.daily, 1);
		faux.setResponses([
			call("mcp__catalog__lookup"),
			fauxAssistantMessage("第一次"),
			call("mcp__catalog__lookup"),
			fauxAssistantMessage("第二次"),
		]);
		await ask(server.daily, "先查");
		expect(await reload(client)).toEqual({
			items: [{ name: "catalog", type: "stdio", connected: true, tools: 1, problems: [] }],
		});
		await ask(server.daily, "再查");
		const [first, second] = (await results(server.daily)).map((r) => readLookup(r.text));
		expect(second).toMatchObject({ pid: first.pid, calls: ["lookup", "lookup"] });
		await config({})(dataDir);
		expect(await reload(client)).toEqual({ items: [] });
		await offered(server.daily, 0);
		expectExited(first.pid);
	}, 15000);

	it("拒绝混用两种连接、无效参数和环境变量，问题不带配置值", async () => {
		const dir = await tempDataDir();
		for (const bad of [
			{ command: "node", type: "http", url: "https://example.com" },
			{ command: "node", headers: { example: SECRET } },
			{ command: "node", args: SECRET },
			{ command: "node", args: [`${SECRET}\0`] },
			{ command: "node", env: { "bad=name": SECRET } },
			{ command: "node", env: { test: `${SECRET}\0` } },
			{ command: "node", enabledTool: [SECRET] },
			{ command: " " },
			{ type: "stdio", url: "https://example.com" },
		]) {
			await config({ bad })(dir);
			const checked = await readMcpConfig(dir);
			expect(checked.ok).toBe(false);
			expect(JSON.stringify(checked)).not.toContain(SECRET);
		}
	});

	it("两个本机进程各自收到参数和凭据，拒绝越权调用，退出一个时只撤下它的工具", async () => {
		vi.stubEnv("TGA_PARENT_ONLY", "host-only");
		onTestFinished(() => {
			vi.unstubAllEnvs();
		});
		const http = await fakeMcp(() => ({ result: { tools: [forecast] } }));
		const { server, faux, logs } = await startTestServer({
			prepare: config({
				a: {
					command: process.execPath,
					args: [SCRIPT, "normal", ...SAMPLE_ARGS],
					env: { TGA_EXAMPLE_A: SECRET },
					enabledTools: ["lookup"],
				},
				b: {
					type: "stdio",
					command: "node",
					args: [SCRIPT, "normal"],
					env: { TGA_EXAMPLE_B: "sample\nvalue = 乙" },
				},
				weather: { type: "http", url: http.url },
				broken: { command: "tga-no-such-mcp-program", args: [SECRET] },
			}),
		});
		const tools = await offered(server.daily, 5);
		expect(tools.map((t) => t.name)).toEqual([
			"mcp__a__lookup",
			"mcp__b__lookup",
			"mcp__b__wait",
			"mcp__b__quit",
			"mcp__weather__forecast",
		]);
		await vi.waitFor(() => expect(logs.join("\n")).toMatch(/MCP broken：.*检查本机启动命令/));
		const messages: string[] = [];
		faux.setResponses([
			call("mcp__a__quit"),
			call("mcp__a__lookup", { query: "示例" }),
			call("mcp__b__lookup"),
			(context) => {
				messages.push(JSON.stringify(context.messages));
				return call("mcp__b__quit");
			},
			fauxAssistantMessage("完成"),
		]);
		await ask(server.daily, "查询");
		const found = await results(server.daily);
		expect(found.map((r) => r.isError)).toEqual([true, false, false, true]);
		const a = readLookup(found[1]!.text);
		const b = readLookup(found[2]!.text);
		expect(a).toMatchObject({
			credential: "A",
			args: SAMPLE_ARGS,
			parentLeaked: false,
			calls: ["lookup"],
			query: "示例",
		});
		expect(b).toMatchObject({ credential: "B", args: [], parentLeaked: false });
		expect(a.pid).not.toBe(b.pid);
		const remaining = await offered(server.daily, 2);
		expect(remaining.map((t) => t.name)).toEqual(["mcp__a__lookup", "mcp__weather__forecast"]);
		expectExited(b.pid);
		const history = await entries(server.daily);
		await server.close();
		expectExited(a.pid);
		const visible = JSON.stringify([logs, messages, history]);
		expect(visible).not.toContain(SECRET);
		expect(visible).not.toContain("sample");
		expect(visible).not.toContain("虚构诊断");
	}, 15_000);

	it("中止只发给对应请求，服务继续可用，关闭时结束未完成的调用", async () => {
		const dir = await tempDataDir();
		await config({ test: { command: process.execPath, args: [SCRIPT, "normal"] } })(dir);
		const registry = createRegistry();
		const mcp = new McpServices(dir, registry, () => {});
		onTestFinished(() => mcp.close());
		await mcp.reload();
		const [lookup, wait] = registry.snapshot().tools();
		const controller = new AbortController();
		const response = wait!.tool.execute(
			{},
			undefined as never,
			withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
		);
		const first = await lookup!.tool.execute({}, undefined as never, BACKGROUND_CONTEXT);
		expect(JSON.stringify(first.output)).toContain("wait");
		controller.abort();
		await expect(response).rejects.toThrow("已中止");
		const next = await lookup!.tool.execute({}, undefined as never, BACKGROUND_CONTEXT);
		expect(next.output?.[0]).toMatchObject({ type: "text", text: expect.stringContaining('"cancelled": 1') });
		const pending = wait!.tool.execute({}, undefined as never, BACKGROUND_CONTEXT);
		const rejected = expect(pending).rejects.toThrow("连接已关闭");
		await mcp.close();
		await rejected;
	});

	it("尚未握手的服务忽略输入关闭和终止信号，关后端仍等进程退出", async () => {
		const { server, dataDir, logs } = await startTestServer({
			prepare: (dir) =>
				config({
					silent: {
						command: process.execPath,
						args: [SCRIPT, "silent", join(dir, "pid")],
						env: { TGA_EXAMPLE_A: SECRET },
					},
				})(dir),
		});
		const pid = await vi.waitFor(async () => Number(await readFile(join(dataDir, "pid"), "utf8")), { timeout: 5000 });
		await server.close();
		expectExited(pid);
		expect(logs.join("\n")).not.toContain(SECRET);
	}, 15_000);

	it("握手超时和关闭相遇时，清理未完成的进程仍由后端等到退出", async () => {
		const dir = await tempDataDir();
		const pidFile = join(dir, "pid");
		await config({ silent: { command: process.execPath, args: [SCRIPT, "silent", pidFile] } })(dir);
		const registry = createRegistry();
		const logs: string[] = [];
		const mcp = new McpServices(dir, registry, (line) => logs.push(line), { timeoutMs: 1500 });
		onTestFinished(() => mcp.close());
		const starting = mcp.reload();
		await vi.waitFor(() => expect(logs.join("\n")).toContain("超时"), { timeout: 6000 });
		const pid = Number(await readFile(pidFile, "utf8"));
		await mcp.close();
		expectExited(pid);
		await starting;
		expect(registry.snapshot().tools()).toHaveLength(0);
	}, 15_000);

	it.runIf(process.platform === "linux")(
		"程序只在指定容器里运行，关闭时清掉不肯退出的服务和子进程，容器不可用时不在宿主机启动",
		async () => {
			const box = await createSandbox();
			onTestFinished(() => box.remove());
			await copyFile(SCRIPT, join(box.workspace, "example.mjs"));
			const local = {
				command: "/usr/bin/node",
				args: ["/workspace/example.mjs", "stubborn", ...SAMPLE_ARGS],
				env: { TGA_EXAMPLE_A: SECRET, PATH: "/example/only" },
				enabledTools: ["lookup"],
			};
			const transport = await stdioTransport(local, box.name);
			expect(transport.options.command).toBe("podman");
			expect(JSON.stringify(transport.options)).not.toContain(SECRET);
			expect(JSON.stringify(transport.options)).not.toContain("/example/only");
			const { server, faux, logs } = await startTestServer({ sandbox: box.name, prepare: config({ local }) });
			await offered(server.daily, 1);
			faux.setResponses([call("mcp__local__lookup"), fauxAssistantMessage("完成")]);
			await ask(server.daily, "查询");
			const [result] = await results(server.daily);
			const info = readLookup(result!.text);
			expect(info).toMatchObject({ container: true, credential: "A", args: SAMPLE_ARGS, parentLeaked: false });
			expect(info.pid).toBeGreaterThan(1);
			expect(info.child).toBeGreaterThan(1);
			expect(JSON.stringify([logs, await entries(server.daily)])).not.toContain(SECRET);
			const check = 'test -z "$TGA_EXAMPLE_A" && test -d /proc/$1 && test -d /proc/$2';
			await run("podman", ["exec", box.name, "sh", "-c", check, "sh", String(info.pid), String(info.child)]);
			await server.close();
			await vi.waitFor(
				async () => {
					await run("podman", [
						"exec",
						box.name,
						"sh",
						"-c",
						"test ! -d /proc/$1 && test ! -d /proc/$2",
						"sh",
						String(info.pid),
						String(info.child),
					]);
				},
				{ timeout: 4000 },
			);
			await box.stop();
			const failed = await startTestServer({
				sandbox: box.name,
				prepare: (dir) =>
					config({ unavailable: { command: process.execPath, args: [SCRIPT, "silent", join(dir, "pid")] } })(dir),
			});
			await vi.waitFor(() => expect(failed.logs.join("\n")).toMatch(/MCP unavailable：.*检查容器状态/), {
				timeout: 5000,
			});
			await offered(failed.server.daily, 0);
			await failed.server.close();
			await expect(readFile(join(failed.dataDir, "pid"))).rejects.toMatchObject({ code: "ENOENT" });
		},
		30_000,
	);
});
