import { describe, expect, it } from "vitest";
import { parseRequest } from "../src/protocol/messages.ts";

/** 把一个值转成一帧文字再解析，模拟网关收到的消息。 */
function parse(value: unknown) {
	return parseRequest(JSON.stringify(value));
}

describe("parseRequest：合法的请求", () => {
	const valid = [
		{ type: "watch", id: "1", conversationId: 1 },
		{ type: "watch", id: "2", conversationId: 1, from: 57 },
		{ type: "unwatch", id: "3", conversationId: 1 },
		{ type: "submit", id: "4", conversationId: 1, requestId: "r-1", text: "你好" },
		{ type: "submit", id: "5", conversationId: 1, requestId: "r-2", text: "你好", whenBusy: "followUp" },
		{ type: "abort", id: "6", conversationId: 1 },
		{ type: "entries", id: "7", conversationId: 1, query: {}, limit: 50 },
		{
			type: "entries",
			id: "8",
			conversationId: 1,
			query: { minEntryId: 2, maxEntryId: 99, order: "ascending" },
			limit: 200,
			cursor: { after: 10 },
		},
		{ type: "create", id: "9", modelFrom: 1 },
		{ type: "list", id: "10" },
		{ type: "models", id: "11" },
		{ type: "setDreamModel", id: "off", model: null },
		{ type: "setDreamModel", id: "dream", model: { provider: "p", modelId: "org/m" } },
		{ type: "setModel", id: "12", conversationId: 1, model: { provider: "deepseek", modelId: "deepseek-flash" } },
		// 模型 ID 里可以有 /，比如 OpenRouter 的模型。
		{ type: "setModel", id: "13", conversationId: 41, model: { provider: "openrouter", modelId: "org/model-x" } },
		{ type: "resolveProvider", id: "14", baseUrl: "https://api.deepseek.com" },
		// 内置厂商不带模型 ID，自定义厂商带。全部是虚构的密钥。
		{ type: "addProvider", id: "15", baseUrl: "https://api.deepseek.com", apiKey: "test-key-1" },
		{
			type: "addProvider",
			id: "16",
			baseUrl: "https://proxy.example.com/v1",
			apiKey: "test-key-2",
			modelIds: ["model-a", "model-b"],
		},
		// 编号最大到 JavaScript 的最大安全整数。
		{ type: "watch", id: "17", conversationId: Number.MAX_SAFE_INTEGER, from: Number.MAX_SAFE_INTEGER },
		{ type: "usage", id: "18" },
		{ type: "tasks", id: "19" },
		{ type: "mcp", id: "20" },
	];

	it.each(valid)("$type（请求编号 $id）通过校验", (request) => {
		expect(parse(request)).toEqual({ ok: true, request });
	});
});

describe("parseRequest：被拒绝的请求", () => {
	it("不是 JSON：取不到请求编号", () => {
		expect(parseRequest("{oops")).toEqual({ ok: false, id: null, message: "不是合法的 JSON" });
	});

	it("不是 JSON 对象：取不到请求编号", () => {
		for (const text of ["[1,2]", "null", "42", '"watch"']) {
			expect(parseRequest(text)).toEqual({ ok: false, id: null, message: "消息必须是一个 JSON 对象" });
		}
	});

	const entries = { type: "entries", id: "9", conversationId: 1, query: {}, limit: 50 };
	const submit = { type: "submit", id: "9", conversationId: 1, requestId: "r", text: "你好" };
	const addProvider = {
		type: "addProvider",
		id: "9",
		baseUrl: "https://proxy.example.com/v1",
		apiKey: "test-key-9",
		modelIds: ["model-a"],
	};
	const rejected: [string, object, string][] = [
		["不认识的种类", { type: "delete", id: "9", conversationId: 1 }, "/type：不认识的消息种类"],
		["没有种类", { id: "9", conversationId: 1 }, "/type：不认识的消息种类"],
		["缺字段", { type: "submit", id: "9", conversationId: 1, requestId: "r" }, "/text：缺少这个字段"],
		["多余字段", { type: "watch", id: "9", conversationId: 1, extra: true }, "/extra：不认识的字段"],
		["用量不带参数", { type: "usage", id: "9", conversationId: 1 }, "/conversationId：不认识的字段"],
		["任务不带参数", { type: "tasks", id: "9", kind: "schedule" }, "/kind：不认识的字段"],
		["MCP 配置只从后端读取", { type: "mcp", id: "9", mcpServers: {} }, "/mcpServers：不认识的字段"],
		["类型不对", { type: "watch", id: "9", conversationId: "1" }, "/conversationId：类型不对"],
		["对话编号为 0", { type: "abort", id: "9", conversationId: 0 }, "/conversationId：超出允许的范围"],
		["条目编号为负数", { type: "watch", id: "9", conversationId: 1, from: -3 }, "/from：超出允许的范围"],
		["条目编号超过安全整数", { type: "watch", id: "9", conversationId: 1, from: 2 ** 53 }, "/from：超出允许的范围"],
		["条目编号是 1e300", { type: "watch", id: "9", conversationId: 1, from: 1e300 }, "/from：超出允许的范围"],
		["对话编号超过安全整数", { type: "abort", id: "9", conversationId: 2 ** 53 }, "/conversationId：超出允许的范围"],
		["minEntryId 超过安全整数", { ...entries, query: { minEntryId: 2 ** 53 } }, "/query/minEntryId：超出允许的范围"],
		["modelFrom 超过安全整数", { type: "create", id: "9", modelFrom: 2 ** 53 }, "/modelFrom：超出允许的范围"],
		["limit 为 0", { ...entries, limit: 0 }, "/limit：超出允许的范围"],
		["limit 为 201", { ...entries, limit: 201 }, "/limit：超出允许的范围"],
		["limit 是小数", { ...entries, limit: 1.5 }, "/limit：类型不对"],
		["消息文字为空", { ...submit, text: "" }, "/text：不能为空"],
		["whenBusy 取值不对", { ...submit, whenBusy: "reject" }, "/whenBusy：取值不对"],
		["query 里有多余字段", { ...entries, query: { limit: 5 } }, "/query/limit：不认识的字段"],
		["order 取值不对", { ...entries, query: { order: "newest" } }, "/query/order：取值不对"],
		["cursor 不是对象", { ...entries, cursor: "abc" }, "/cursor：类型不对"],
		["create 缺 modelFrom", { type: "create", id: "9" }, "/modelFrom：缺少这个字段"],
		["modelFrom 为 0", { type: "create", id: "9", modelFrom: 0 }, "/modelFrom：超出允许的范围"],
		["modelFrom 不是数字", { type: "create", id: "9", modelFrom: "1" }, "/modelFrom：类型不对"],
		["list 带多余字段", { type: "list", id: "9", conversationId: 1 }, "/conversationId：不认识的字段"],
		["models 带多余字段", { type: "models", id: "9", conversationId: 1 }, "/conversationId：不认识的字段"],
		["setDreamModel 缺 model", { type: "setDreamModel", id: "9" }, "/model：缺少这个字段"],
		[
			"整理模型不能带对话编号",
			{ type: "setDreamModel", id: "9", conversationId: 1, model: { provider: "p", modelId: "m" } },
			"/conversationId：不认识的字段",
		],
		[
			"整理模型的编号为空",
			{ type: "setDreamModel", id: "9", model: { provider: "p", modelId: "" } },
			"/model/modelId：不能为空",
		],
		["setModel 缺 model", { type: "setModel", id: "9", conversationId: 1 }, "/model：缺少这个字段"],
		[
			"setModel 缺对话编号",
			{ type: "setModel", id: "9", model: { provider: "p", modelId: "m" } },
			"/conversationId：缺少这个字段",
		],
		[
			"setModel 的厂商为空",
			{ type: "setModel", id: "9", conversationId: 1, model: { provider: "", modelId: "m" } },
			"/model/provider：不能为空",
		],
		[
			"setModel 的模型缺 modelId",
			{ type: "setModel", id: "9", conversationId: 1, model: { provider: "p" } },
			"/model/modelId：缺少这个字段",
		],
		[
			"setModel 的模型有多余字段",
			{ type: "setModel", id: "9", conversationId: 1, model: { provider: "p", modelId: "m", api: "x" } },
			"/model/api：不认识的字段",
		],
		[
			"setModel 的 model 写成字符串",
			{ type: "setModel", id: "9", conversationId: 1, model: "p/m" },
			"/model：类型不对",
		],
		["resolveProvider 的地址为空", { type: "resolveProvider", id: "9", baseUrl: "" }, "/baseUrl：不能为空"],
		["resolveProvider 缺地址", { type: "resolveProvider", id: "9" }, "/baseUrl：缺少这个字段"],
		["addProvider 缺密钥", { ...addProvider, apiKey: undefined }, "/apiKey：缺少这个字段"],
		["addProvider 的密钥为空", { ...addProvider, apiKey: "" }, "/apiKey：不能为空"],
		["addProvider 的模型 ID 列表为空", { ...addProvider, modelIds: [] }, "/modelIds：至少要有一项"],
		["addProvider 的模型 ID 为空", { ...addProvider, modelIds: ["model-a", ""] }, "/modelIds/1：不能为空"],
		["addProvider 的模型 ID 写成字符串", { ...addProvider, modelIds: "model-a" }, "/modelIds：类型不对"],
		["addProvider 带多余字段", { ...addProvider, api: "openai-completions" }, "/api：不认识的字段"],
	];

	it.each(rejected)("%s：回 bad_request 的原因，并带上请求编号", (_name, value, message) => {
		expect(parse(value)).toEqual({ ok: false, id: "9", message });
	});

	it("请求编号缺失、为空或不是字符串时，回应里的编号为 null", () => {
		expect(parse({ type: "watch", conversationId: 1 })).toEqual({
			ok: false,
			id: null,
			message: "/id：缺少这个字段",
		});
		expect(parse({ type: "watch", id: "", conversationId: 1 })).toEqual({
			ok: false,
			id: null,
			message: "/id：不能为空",
		});
		expect(parse({ type: "watch", id: 7, conversationId: 1 })).toEqual({
			ok: false,
			id: null,
			message: "/id：类型不对",
		});
	});

	it("同时有几处错误时一起报出", () => {
		const result = parse({ type: "submit", id: "9", conversationId: 0, requestId: "r" });
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.message).toContain("/conversationId：超出允许的范围");
		expect(result.message).toContain("/text：缺少这个字段");
	});

	it("错误原因里不出现消息内容", () => {
		const content = "这段内容不应出现在错误回应里";
		const result = parse({ ...submit, text: content, whenBusy: content, extra: content });
		expect(result.ok).toBe(false);
		expect(JSON.stringify(result)).not.toContain(content);
	});

	it("添加厂商的请求被拒绝时，错误原因里不出现密钥", () => {
		const key = "test-key-should-not-echo";
		for (const value of [
			{ ...addProvider, apiKey: key, modelIds: [] },
			{ ...addProvider, apiKey: key, extra: key },
			{ ...addProvider, apiKey: key, modelIds: key },
			{ ...addProvider, apiKey: [key] },
		]) {
			const result = parse(value);
			expect(result.ok).toBe(false);
			expect(JSON.stringify(result)).not.toContain(key);
		}
	});
});
