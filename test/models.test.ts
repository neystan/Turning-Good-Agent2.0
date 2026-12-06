import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadModels } from "../src/server/models.ts";
import { StartupError } from "../src/server/startup-error.ts";

// 全部是虚构的密钥。
const KEY = "sk-test-key-in-file";
const PROXY_KEY = "sk-test-proxy-key";

let dir: string;
let path: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "tga-models-"));
	path = join(dir, "models.json");
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

/** 把一个值写成 models.json。 */
function writeModels(value: unknown): Promise<void> {
	return writeFile(path, JSON.stringify(value, null, 2));
}

/** 读取 models.json，确认它被拒绝，返回错误。 */
async function loadError(): Promise<StartupError> {
	const error = await loadModels(path).then(
		() => undefined,
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(StartupError);
	return error as StartupError;
}

/** 一个合法的自定义厂商，测试里在它的基础上改出各种错误。 */
const proxy = {
	baseUrl: "https://proxy.example.com/v1",
	apiKey: PROXY_KEY,
	models: [{ id: "model-a" }],
};

describe("loadModels：合法的 models.json", () => {
	it("内置厂商：默认模型是内置目录里的第一个，密钥来自 models.json 而不是环境变量", async () => {
		vi.stubEnv("DEEPSEEK_API_KEY", "sk-test-from-env");
		await writeModels({ providers: { deepseek: { apiKey: KEY } } });
		const { models, defaultModel } = await loadModels(path);
		expect(defaultModel).toEqual({ provider: "deepseek", modelId: "deepseek-flash" });
		expect((await models.getAuth("deepseek"))?.auth.apiKey).toBe(KEY);
	});

	it("自定义厂商：补上默认值，默认模型是 models 的第一项，密钥来自 models.json", async () => {
		await writeModels({
			providers: {
				"my-proxy": {
					...proxy,
					api: "openai-completions",
					models: [
						{ id: "model-a" },
						{
							id: "model-b",
							name: "Model B",
							reasoning: true,
							input: ["text", "image"],
							contextWindow: 64000,
							maxTokens: 8000,
						},
					],
				},
			},
		});
		const { models, defaultModel } = await loadModels(path);
		expect(defaultModel).toEqual({ provider: "my-proxy", modelId: "model-a" });
		expect((await models.getAuth("my-proxy"))?.auth.apiKey).toBe(PROXY_KEY);
		expect(models.getModel("my-proxy", "model-a")).toMatchObject({
			id: "model-a",
			name: "model-a",
			api: "openai-completions",
			provider: "my-proxy",
			baseUrl: "https://proxy.example.com/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 16384,
		});
		expect(models.getModel("my-proxy", "model-b")).toMatchObject({
			name: "Model B",
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 64000,
			maxTokens: 8000,
		});
	});

	it("按文件顺序取第一个厂商作默认，只注册文件里出现的厂商", async () => {
		await writeModels({ providers: { "my-proxy": proxy, deepseek: { apiKey: KEY } } });
		const { models, defaultModel } = await loadModels(path);
		expect(defaultModel).toEqual({ provider: "my-proxy", modelId: "model-a" });
		expect(models.getProviders().map((provider) => provider.id)).toEqual(["my-proxy", "deepseek"]);
	});

	it("接受开头带 BOM 的文件", async () => {
		await writeFile(path, `﻿${JSON.stringify({ providers: { deepseek: { apiKey: KEY } } })}`);
		expect((await loadModels(path)).defaultModel.provider).toBe("deepseek");
	});
});

describe("loadModels：有问题的 models.json", () => {
	it("文件不存在", async () => {
		const error = await loadError();
		expect(error.message).toContain(`models.json 有问题：${path}`);
		expect(error.message).toContain("找不到这个文件");
	});

	it("不是合法的 JSON：给出行号和列号，不带出错位置附近的密钥", async () => {
		await writeFile(path, `{\n  "providers": { "deepseek": { "apiKey": "${KEY}" "x": 1 } }\n}`);
		const error = await loadError();
		expect(error.message).toMatch(/不是合法的 JSON（第 2 行第 \d+ 列附近）/);
		expect(error.message).not.toContain(KEY);
	});

	const rejected: [string, unknown, string][] = [
		["文件内容不是对象", [], "文件内容必须是一个 JSON 对象"],
		["缺少 providers", {}, "/providers：缺少这个字段"],
		["顶层有不认识的字段", { providers: { deepseek: { apiKey: KEY } }, version: 1 }, "/version：不认识的字段"],
		["providers 不是对象", { providers: [] }, "/providers：类型不对"],
		["一个厂商都没有", { providers: {} }, "/providers：至少要有一个厂商"],
		["厂商不是对象", { providers: { deepseek: KEY } }, "/providers/deepseek：类型不对"],
		[
			"内置厂商写了密钥以外的字段",
			{ providers: { deepseek: { apiKey: KEY, baseUrl: "https://example.com" } } },
			"/providers/deepseek/baseUrl：内置厂商只能写 apiKey",
		],
		["密钥为空", { providers: { deepseek: { apiKey: "" } } }, "/providers/deepseek/apiKey：不能为空"],
		["密钥不是字符串", { providers: { deepseek: { apiKey: 42 } } }, "/providers/deepseek/apiKey：类型不对"],
		[
			"自定义厂商缺 baseUrl",
			{ providers: { "my-proxy": { ...proxy, baseUrl: undefined } } },
			"/providers/my-proxy/baseUrl：缺少这个字段",
		],
		[
			"自定义厂商缺 models",
			{ providers: { "my-proxy": { ...proxy, models: undefined } } },
			"/providers/my-proxy/models：缺少这个字段",
		],
		[
			"自定义厂商的 models 为空",
			{ providers: { "my-proxy": { ...proxy, models: [] } } },
			"/providers/my-proxy/models：至少要有一项",
		],
		[
			"api 不是 openai-completions",
			{ providers: { "my-proxy": { ...proxy, api: "anthropic-messages" } } },
			"/providers/my-proxy/api：取值不对",
		],
		[
			"自定义厂商有不认识的字段",
			{ providers: { "my-proxy": { ...proxy, headers: {} } } },
			"/providers/my-proxy/headers：不认识的字段",
		],
		[
			"模型没有 id",
			{ providers: { "my-proxy": { ...proxy, models: [{ name: "A" }] } } },
			"/providers/my-proxy/models/0/id：缺少这个字段",
		],
		[
			"模型有不认识的字段",
			{ providers: { "my-proxy": { ...proxy, models: [{ id: "a", cost: {} }] } } },
			"/providers/my-proxy/models/0/cost：不认识的字段",
		],
		[
			"contextWindow 不是正整数",
			{ providers: { "my-proxy": { ...proxy, models: [{ id: "a", contextWindow: 0 }] } } },
			"/providers/my-proxy/models/0/contextWindow：必须是正整数",
		],
		[
			"input 取值不对",
			{ providers: { "my-proxy": { ...proxy, models: [{ id: "a", input: ["audio"] }] } } },
			"/providers/my-proxy/models/0/input/0：取值不对",
		],
	];

	it.each(rejected)("%s：说明问题，附上文件路径和正确写法，不带密钥", async (_name, value, problem) => {
		await writeModels(value);
		const { message } = await loadError();
		expect(message).toContain(`models.json 有问题：${path}`);
		expect(message).toContain(`  ${problem}`);
		expect(message).toContain("正确的写法：");
		expect(message).toContain('"baseUrl": "https://proxy.example.com/v1"');
		expect(message).not.toContain(KEY);
		expect(message).not.toContain(PROXY_KEY);
	});

	it("几个厂商的问题一起报出", async () => {
		await writeModels({
			providers: { deepseek: { apiKey: "" }, "my-proxy": { ...proxy, api: "openai-responses" } },
		});
		const { message } = await loadError();
		expect(message).toContain("/providers/deepseek/apiKey：不能为空");
		expect(message).toContain("/providers/my-proxy/api：取值不对");
	});
});
