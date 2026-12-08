import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadModels, type ModelsJson, providerForUrl, readModels, withProvider } from "../src/server/models.ts";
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

/** 模型名是"中文"的 models.json，name 的两个字按 encoded 的字节写，其余是 ASCII。 */
function withName(encoded: Buffer): Buffer {
	const json = JSON.stringify({ providers: { "my-proxy": { ...proxy, models: [{ id: "model-a", name: "NAME" }] } } });
	const [head = "", tail = ""] = json.split("NAME");
	return Buffer.concat([Buffer.from(head), encoded, Buffer.from(tail)]);
}

/** "中文"的 GBK 编码。 */
const GBK_NAME = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);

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
		await writeFile(path, `\uFEFF${JSON.stringify({ providers: { deepseek: { apiKey: KEY } } })}`);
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

	it("排在第一个的内置厂商在目录里没有对话模型（typesafe）：拒绝启动，因为算不出默认模型", async () => {
		await writeModels({ providers: { typesafe: { apiKey: KEY }, deepseek: { apiKey: KEY } } });
		const { message } = await loadError();
		expect(message).toContain("  /providers/typesafe：pi-ai 的内置目录里没有这个厂商的对话模型，不能排在第一个");
	});

	it("读不了文件（比如 models.json 是个文件夹）：只说原因的代号", async () => {
		await mkdir(path);
		const { message } = await loadError();
		expect(message).toContain(`models.json 有问题：${path}`);
		expect(message).toContain("  读不了这个文件（EISDIR）");
	});

	it("不是 UTF-8 编码（比如模型名存成了 GBK）：拒绝启动，写明是哪个文件、要存成 UTF-8；同样的内容存成 UTF-8 就能启动", async () => {
		await writeFile(path, withName(GBK_NAME));
		const { message } = await loadError();
		expect(message).toContain(`models.json 有问题：${path}`);
		expect(message).toContain("  不是 UTF-8 编码，要存成 UTF-8");
		expect(message).not.toContain(PROXY_KEY);

		await writeFile(path, withName(Buffer.from("中文")));
		const { models } = await loadModels(path);
		expect(models.getModels("my-proxy").map((model) => model.name)).toEqual(["中文"]);
	});
});

describe("readModels：运行中重新读取用，有问题时返回问题列表而不抛错", () => {
	it("合法时返回建好的 Models：厂商按文件顺序注册，密钥来自文件", async () => {
		await writeModels({ providers: { "my-proxy": proxy, deepseek: { apiKey: KEY } } });
		const read = await readModels(path);
		if (!read.ok) throw new Error(`应当读取成功：${read.problems.join("；")}`);
		expect(read.models.getProviders().map((provider) => provider.id)).toEqual(["my-proxy", "deepseek"]);
		expect((await read.models.getAuth("my-proxy"))?.auth.apiKey).toBe(PROXY_KEY);
		expect((await read.models.getAuth("deepseek"))?.auth.apiKey).toBe(KEY);
	});

	it("字段有问题：按文件顺序列出全部问题，只有位置和原因，不带路径、正确写法和密钥", async () => {
		await writeModels({
			providers: { deepseek: { apiKey: "" }, "my-proxy": { ...proxy, api: "openai-responses" } },
		});
		expect(await readModels(path)).toEqual({
			ok: false,
			problems: ["/providers/deepseek/apiKey：不能为空", "/providers/my-proxy/api：取值不对"],
		});
	});

	it("找不到文件、不是合法的 JSON、读不了文件、不是 UTF-8，都返回问题", async () => {
		expect(await readModels(path)).toEqual({ ok: false, problems: ["找不到这个文件"] });

		await writeFile(path, `{\n  "providers": { "deepseek": { "apiKey": "${KEY}" "x": 1 } }\n}`);
		const broken = await readModels(path);
		if (broken.ok) throw new Error("应当读取失败");
		expect(broken.problems).toHaveLength(1);
		expect(broken.problems[0]).toMatch(/^不是合法的 JSON（第 2 行第 \d+ 列附近）$/);

		await rm(path);
		await mkdir(path);
		expect(await readModels(path)).toEqual({ ok: false, problems: ["读不了这个文件（EISDIR）"] });

		await rm(path, { recursive: true });
		await writeFile(path, withName(GBK_NAME));
		expect(await readModels(path)).toEqual({ ok: false, problems: ["不是 UTF-8 编码，要存成 UTF-8"] });
	});

	it("第一个厂商没有对话模型也能读：这一条只在启动时检查，因为默认模型只在启动时用", async () => {
		// typesafe 在 pi-ai 1.5.0 的内置目录里没有对话模型。
		await writeModels({ providers: { typesafe: { apiKey: KEY }, deepseek: { apiKey: KEY } } });
		const read = await readModels(path);
		expect(read.ok).toBe(true);
	});
});

describe("providerForUrl：按主机名认厂商", () => {
	const recognized: [string, string, string, boolean][] = [
		["内置厂商的地址", "https://api.deepseek.com", "deepseek", true],
		["不看路径", "https://api.deepseek.com/v1", "deepseek", true],
		["去掉首尾空白，大小写和默认端口不影响", "  HTTPS://API.DeepSeek.com:443/  ", "deepseek", true],
		["另一个内置厂商", "https://api.openai.com/v1", "openai", true],
		["自定义厂商：厂商名是主机名", "https://proxy.example.com/v1", "proxy.example.com", false],
		["带端口时连端口", "http://localhost:11434/v1", "localhost:11434", false],
		["内置厂商的主机换了端口就不算", "https://api.deepseek.com:8443", "api.deepseek.com:8443", false],
	];

	it.each(recognized)("%s", (_name, baseUrl, provider, builtin) => {
		expect(providerForUrl(baseUrl)).toEqual({ ok: true, provider, builtin });
	});

	it.each(["api.deepseek.com", "ftp://example.com/v1", "https://", ""])("不是 http 或 https 网址：%j", (baseUrl) => {
		expect(providerForUrl(baseUrl)).toEqual({ ok: false, message: "接口地址要以 http:// 或 https:// 开头" });
	});

	it("对应多个内置厂商时认不出，列出它们", () => {
		expect(providerForUrl("https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1")).toEqual({
			ok: false,
			message:
				"这个地址对应多个内置厂商：qwen-token-plan、qwen-token-plan-individual，请在 models.json 里手工写明用哪一个",
		});
	});

	it("主机名和内置厂商的 ID 一样时不按自定义厂商写", () => {
		expect(providerForUrl("http://deepseek/v1")).toEqual({
			ok: false,
			message: "主机名 deepseek 和内置厂商重名，请在 models.json 里手工写",
		});
	});
});

describe("withProvider：算出写入一个厂商以后的内容", () => {
	/** 一份已有的内容：一个自定义厂商（手工写了上下文长度），一个内置厂商。 */
	function existing(): ModelsJson {
		return {
			providers: {
				"my-proxy": {
					baseUrl: "https://proxy.example.com/v1",
					apiKey: "test-key-old-proxy",
					api: "openai-completions",
					models: [{ id: "model-a", contextWindow: 64000 }],
				},
				deepseek: { apiKey: "test-key-old-deepseek" },
			},
		};
	}

	/** 写入一个厂商，同时确认传入的内容没被改动。 */
	function write(entry: Parameters<typeof withProvider>[1], json = existing()) {
		const before = structuredClone(json);
		const result = withProvider(json, entry);
		expect(json).toEqual(before);
		return result;
	}

	const builtin = { builtin: true, baseUrl: "https://api.openai.com/v1", modelIds: [] };
	const custom = { builtin: false, baseUrl: "https://other.example.com/v1" };

	it("新的内置厂商只写密钥，加在最后", () => {
		const { json, created } = write({ ...builtin, provider: "openai", apiKey: "test-key-new" });
		expect(created).toBe(true);
		expect(Object.keys(json.providers)).toEqual(["my-proxy", "deepseek", "openai"]);
		expect(json.providers.openai).toEqual({ apiKey: "test-key-new" });
	});

	it("已有的内置厂商换成新密钥，留在原来的位置", () => {
		const { json, created } = write({ ...builtin, provider: "deepseek", apiKey: "test-key-new" });
		expect(created).toBe(false);
		expect(Object.keys(json.providers)).toEqual(["my-proxy", "deepseek"]);
		expect(json.providers.deepseek).toEqual({ apiKey: "test-key-new" });
	});

	it("新的自定义厂商：地址、密钥、openai-completions 和模型，重复的模型 ID 只写一次，加在最后", () => {
		const { json, created } = write({
			...custom,
			provider: "other.example.com",
			apiKey: "test-key-new",
			modelIds: ["model-x", "model-y", "model-x"],
		});
		expect(created).toBe(true);
		expect(Object.keys(json.providers)).toEqual(["my-proxy", "deepseek", "other.example.com"]);
		expect(json.providers["other.example.com"]).toEqual({
			baseUrl: "https://other.example.com/v1",
			apiKey: "test-key-new",
			api: "openai-completions",
			models: [{ id: "model-x" }, { id: "model-y" }],
		});
	});

	it("已有的自定义厂商：换成新地址和新密钥，原有的模型连同参数保留，新的模型 ID 加在后面", () => {
		const { json, created } = write({
			...custom,
			provider: "my-proxy",
			apiKey: "test-key-new",
			modelIds: ["model-b", "model-a"],
		});
		expect(created).toBe(false);
		expect(Object.keys(json.providers)).toEqual(["my-proxy", "deepseek"]);
		expect(json.providers["my-proxy"]).toEqual({
			baseUrl: "https://other.example.com/v1",
			apiKey: "test-key-new",
			api: "openai-completions",
			models: [{ id: "model-a", contextWindow: 64000 }, { id: "model-b" }],
		});
	});

	it("已有的自定义厂商原来没写 api 时，仍然不写", () => {
		const json: ModelsJson = {
			providers: { "my-proxy": { baseUrl: "https://proxy.example.com/v1", apiKey: "k", models: [{ id: "a" }] } },
		};
		const result = write({ ...custom, provider: "my-proxy", apiKey: "test-key-new", modelIds: ["b"] }, json);
		expect(result.json.providers["my-proxy"]).not.toHaveProperty("api");
	});
});
