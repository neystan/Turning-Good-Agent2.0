// 读取并校验 models.json，构建 pi-ai 的 Models，算出默认模型。
// 密钥只来自 models.json，不读环境变量；报错时只说字段位置和原因，永远不带字段的值，避免泄露密钥。
import { readFile } from "node:fs/promises";
import {
	createModels,
	createProvider,
	envApiKeyAuth,
	InMemoryCredentialStore,
	type Model,
	type Models,
	type Provider,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { ModelRef } from "@earendil-works/pi-durable";
import {
	arr,
	bool,
	compile,
	int,
	map,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	unknown,
	type ValidationError,
} from "@earendil-works/pi-schema";
import { StartupError } from "./startup-error.ts";

/** 启动后端要用的模型：pi-ai 的 Models，以及第一次创建根对话时用的默认模型。 */
export type ModelSetup = { models: Models; defaultModel: ModelRef };

const NonEmpty = str({ minLength: 1 });
const ModelEntry = obj({
	id: NonEmpty,
	name: opt(NonEmpty),
	reasoning: opt(bool()),
	input: opt(arr(oneOf(["text", "image"]))),
	contextWindow: opt(int({ minimum: 1 })),
	maxTokens: opt(int({ minimum: 1 })),
});
const CustomProviderSchema = obj({
	baseUrl: NonEmpty,
	apiKey: NonEmpty,
	api: opt(oneOf(["openai-completions"])),
	models: arr(ModelEntry, { minItems: 1 }),
});
type ModelEntryConfig = Static<typeof ModelEntry>;
type CustomProviderConfig = Static<typeof CustomProviderSchema>;

/** 文件顶层只确认 providers 是对象；每个厂商再按是不是内置厂商分别校验。 */
const fileValidator = compile(obj({ providers: map(unknown()) }));
/** 内置厂商只能写密钥。 */
const builtinValidator = compile(obj({ apiKey: NonEmpty }));
/** 其他厂商：自己的地址、密钥和模型列表，接口目前只支持 openai-completions。 */
const customValidator = compile(CustomProviderSchema);

/** 每条 models.json 报错后面都附上的正确写法。 */
const FORMAT_HELP = `正确的写法：
- providers 下至少写一个厂商，键是厂商 ID。
- pi-ai 的内置厂商（例如 deepseek）只写 apiKey。
- 其他厂商必须写 baseUrl、apiKey、models；api 可以省略，目前只支持 openai-completions。
- models 的每一项必须写 id；name、reasoning、input（text、image）、contextWindow、maxTokens 可以省略。
- apiKey 按原样使用，不读环境变量。

例子：
{
  "providers": {
    "deepseek": { "apiKey": "sk-..." },
    "my-proxy": {
      "baseUrl": "https://proxy.example.com/v1",
      "apiKey": "...",
      "api": "openai-completions",
      "models": [{ "id": "model-a", "contextWindow": 128000 }]
    }
  }
}`;

/** pi-schema 报错的 keyword 对应的中文原因。 */
const REASONS: Readonly<Record<string, string>> = {
	required: "缺少这个字段",
	additionalProperties: "不认识的字段",
	type: "类型不对",
	minimum: "必须是正整数",
	minLength: "不能为空",
	minItems: "至少要有一项",
	enum: "取值不对",
};

/** 一个通过校验的厂商：pi-ai 的厂商对象和它的密钥。 */
type CheckedProvider = { provider: Provider; apiKey: string };

/** 读取并校验 models.json 的结果：建好的 Models，或者问题列表。每条问题是"字段位置：原因"，不带字段的值。 */
export type ModelsRead = { ok: true; models: Models } | { ok: false; problems: string[] };

/** 中间步骤的结果：成功时带着值，失败时带着问题列表。 */
type Checked<T> = { ok: true; value: T } | { ok: false; problems: string[] };

/** 启动时读取 models.json：建好 Models，算出默认模型。文件有问题时抛出 StartupError。 */
export async function loadModels(path: string): Promise<ModelSetup> {
	const read = await readModels(path);
	if (!read.ok) throw configError(path, read.problems);
	const { models } = read;
	// 默认模型：第一个厂商的第一个对话模型。内置厂商取 pi-ai 内置目录的顺序，其他厂商取 models 的顺序。
	// 厂商按文件里的顺序注册，至少有一个。
	const first = models.getProviders()[0]!.id;
	const modelId = models.getModels(first)[0]?.id;
	if (modelId === undefined) {
		throw configError(path, [`/providers/${first}：pi-ai 的内置目录里没有这个厂商的对话模型，不能排在第一个`]);
	}
	return { models, defaultModel: { provider: first, modelId } };
}

/** 读取并校验 models.json，建好 pi-ai 的 Models。文件有问题时返回问题列表，不抛错；启动时和运行中重新读取都用它。 */
export async function readModels(path: string): Promise<ModelsRead> {
	const json = await readJson(path);
	if (!json.ok) return json;
	const checked = checkProviders(json.value);
	if (!checked.ok) return checked;
	return { ok: true, models: await buildModels(checked.value) };
}

/** 用通过校验的厂商建一份 Models：按文件顺序注册，密钥存进凭据存储。 */
async function buildModels(checked: readonly CheckedProvider[]): Promise<Models> {
	const credentials = new InMemoryCredentialStore();
	const models = createModels({ credentials });
	for (const { provider, apiKey } of checked) {
		// 存了凭据的厂商不会再去读环境变量。
		await credentials.modify(provider.id, async () => ({ type: "api_key", key: apiKey }));
		models.setProvider(provider);
	}
	return models;
}

/**
 * 读取文件并解析 JSON。读不了时只说原因的代号（比如 EACCES）。
 * 不把 JSON.parse 的报错原文写进问题：原文可能带着出错位置附近的文字，也就可能带着密钥。
 */
async function readJson(path: string): Promise<Checked<unknown>> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return {
			ok: false,
			problems: [code === "ENOENT" ? "找不到这个文件" : `读不了这个文件（${code ?? "原因不明"}）`],
		};
	}
	try {
		// Windows 上有些编辑器保存的 UTF-8 文件开头带 BOM，JSON.parse 不接受，先去掉。
		return { ok: true, value: JSON.parse(text.replace(/^﻿/, "")) };
	} catch (error) {
		// 只取报错里的行号和列号。
		const position = /\(line (\d+) column (\d+)\)/.exec((error as Error).message);
		return {
			ok: false,
			problems: [position ? `不是合法的 JSON（第 ${position[1]} 行第 ${position[2]} 列附近）` : "不是合法的 JSON"],
		};
	}
}

/** 按文件顺序校验每个厂商；有问题时一次报出全部问题。 */
function checkProviders(value: unknown): Checked<CheckedProvider[]> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return { ok: false, problems: ["文件内容必须是一个 JSON 对象"] };
	}
	if (!fileValidator.check(value)) {
		return { ok: false, problems: fileValidator.errors(value).map((error) => describe(error, "")) };
	}
	const entries = Object.entries(value.providers);
	if (entries.length === 0) return { ok: false, problems: ["/providers：至少要有一个厂商"] };

	const builtins = new Map(builtinProviders().map((provider) => [provider.id, provider]));
	const problems: string[] = [];
	const checked: CheckedProvider[] = [];
	for (const [id, config] of entries) {
		const base = `/providers/${id}`;
		const builtin = builtins.get(id);
		if (builtin !== undefined) {
			if (builtinValidator.check(config)) checked.push({ provider: builtin, apiKey: config.apiKey });
			else problems.push(...builtinValidator.errors(config).map((error) => describe(error, base, "builtin")));
		} else if (customValidator.check(config)) {
			checked.push({ provider: customProvider(id, config), apiKey: config.apiKey });
		} else {
			problems.push(...customValidator.errors(config).map((error) => describe(error, base)));
		}
	}
	return problems.length > 0 ? { ok: false, problems } : { ok: true, value: checked };
}

/** 用 openai-completions 接口注册一个自定义厂商。认证的环境变量列表留空，只从凭据存储取密钥。 */
function customProvider(id: string, config: CustomProviderConfig): Provider {
	return createProvider({
		id,
		baseUrl: config.baseUrl,
		auth: { apiKey: envApiKeyAuth(id, []) },
		models: config.models.map((entry) => customModel(id, config.baseUrl, entry)),
		api: openAICompletionsApi(),
	});
}

/** 补全一个自定义模型。默认值和 pi 官方 models.json 一致（pi-coding-agent 1.5.0），费用记为 0。 */
function customModel(provider: string, baseUrl: string, entry: ModelEntryConfig): Model<"openai-completions"> {
	return {
		id: entry.id,
		name: entry.name ?? entry.id,
		api: "openai-completions",
		provider,
		baseUrl,
		reasoning: entry.reasoning ?? false,
		input: entry.input ?? ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: entry.contextWindow ?? 128000,
		maxTokens: entry.maxTokens ?? 16384,
	};
}

/** 把一条校验错误写成"字段位置：原因"。不带字段的值。 */
function describe(error: ValidationError, base: string, kind?: "builtin"): string {
	const reason =
		kind === "builtin" && error.keyword === "additionalProperties"
			? "内置厂商只能写 apiKey"
			: (REASONS[error.keyword] ?? "不符合要求");
	return `${base}${error.path}：${reason}`;
}

/** 把文件路径、问题列表和正确写法拼成一个启动错误。 */
function configError(path: string, problems: readonly string[]): StartupError {
	const lines = problems.map((problem) => `  ${problem}`).join("\n");
	return new StartupError(`models.json 有问题：${path}\n${lines}\n\n${FORMAT_HELP}`);
}
