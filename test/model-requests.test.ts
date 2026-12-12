import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { ConversationId } from "@earendil-works/pi-durable";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { ModelRef, Result, ResultValue } from "../src/protocol/messages.ts";
import type { Server } from "../src/server/serve.ts";
import type { TestClient } from "./fixtures/test-client.ts";
import { startFileServer, startTestServer } from "./fixtures/test-server.ts";
import { entriesOf, isIdle, liveText } from "./fixtures/view.ts";

// 全部是虚构的地址和密钥。用 models.json 的测试只请求本机上的假厂商，不请求真的模型。
const KEY = "test-key-model-requests";
const BROKEN_KEY = "test-key-in-broken-file";

/** 一个自定义厂商：虚构的地址，给定的模型。 */
function proxy(...modelIds: string[]) {
	return { baseUrl: "https://proxy.example.com/v1", apiKey: KEY, models: modelIds.map((id) => ({ id })) };
}

/** 一个写错的 models.json：api 取值不对。文件里的密钥不能出现在回应和日志里。 */
const BROKEN = {
	providers: { "my-proxy": { ...proxy("model-x"), apiKey: BROKEN_KEY, api: "anthropic-messages" } },
};

/** 回应成功时的 value；失败时抛出，带上错误码和原因。 */
function okValue<T>(result: Result): T {
	if (!result.ok) throw new Error(`请求失败：${result.error.code} ${result.error.message}`);
	return result.value as T;
}

/** 列出模型。 */
async function listModels(client: TestClient): Promise<ResultValue["models"]> {
	return okValue(await client.request({ type: "models" }));
}

/** 换对话的模型，返回原始回应。 */
function setModel(client: TestClient, conversationId: number, model: ModelRef): Promise<Result> {
	return client.request({ type: "setModel", conversationId, model });
}

/** 写成"厂商/模型"。 */
function refs(...names: string[]): ModelRef[] {
	return names.map((name) => {
		const [provider = "", modelId = ""] = name.split("/");
		return { provider, modelId };
	});
}

/** 后端里某个对话当前的模型（直接问 pi-durable，不经过协议）。 */
async function modelOf(server: Server, conversationId: number): Promise<ModelRef | undefined> {
	const conversation = await server.harness.conversation(conversationId as ConversationId, BACKGROUND_CONTEXT);
	return (await conversation?.agent(BACKGROUND_CONTEXT))?.model;
}

/** 假厂商收到的一个请求：请求头里的密钥和请求的模型。 */
type ProviderRequest = { authorization: string | undefined; model: unknown };

/**
 * 在 127.0.0.1 上起一个假厂商：记下收到的每个请求，一律回 401。只用来确认后端发出的请求用了哪个模型、哪个密钥。
 * 测试结束时关闭。
 */
async function startCaptureProvider(): Promise<{ baseUrl: string; requests: ProviderRequest[] }> {
	const requests: ProviderRequest[] = [];
	const server = createServer((request, response) => {
		let body = "";
		request.on("data", (chunk: Buffer) => {
			body += chunk.toString();
		});
		request.on("end", () => {
			requests.push({ authorization: request.headers.authorization, model: JSON.parse(body).model });
			response.writeHead(401, { "Content-Type": "application/json" });
			response.end(JSON.stringify({ error: { message: "密钥不对（测试用的假厂商）" } }));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
	return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, requests };
}

/** 视图里每条回答是哪个模型答的，按顺序。 */
function answerModels(client: TestClient, conversationId: number): string[] {
	return entriesOf(client.views.get(conversationId), "pi.assistant").map(
		(entry) => (entry.model?.[0] as unknown as { model: string }).model,
	);
}

describe("models", () => {
	it("按厂商在文件里的顺序列出所有对话模型：自定义厂商按 models 的顺序，内置厂商按内置目录的顺序", async () => {
		const { connect } = await startFileServer({
			providers: { "my-proxy": proxy("model-a", "model-b"), deepseek: { apiKey: KEY } },
		});
		const client = await connect();
		const deepseek = builtinProviders()
			.find((provider) => provider.id === "deepseek")
			?.getModels()
			.map((model) => ({ provider: "deepseek", modelId: model.id }));
		expect(deepseek?.length).toBeGreaterThan(0);
		expect(await listModels(client)).toEqual({
			items: [...refs("my-proxy/model-a", "my-proxy/model-b"), ...(deepseek ?? [])],
		});
	});

	it("每次都先重新读取：改了文件马上看到；写错时列上次读成功的，带上问题、写日志，不带密钥；改好后问题消失", async () => {
		const { connect, writeModels, logs } = await startFileServer({ providers: { "my-proxy": proxy("model-a") } });
		const client = await connect();

		await writeModels({ providers: { "my-proxy": proxy("model-a", "model-c") } });
		expect(await listModels(client)).toEqual({ items: refs("my-proxy/model-a", "my-proxy/model-c") });

		await writeModels(BROKEN);
		const broken = await client.request({ type: "models" });
		expect(okValue(broken)).toEqual({
			items: refs("my-proxy/model-a", "my-proxy/model-c"),
			problems: ["/providers/my-proxy/api：取值不对"],
		});
		expect(logs.some((line) => line.startsWith("重新读取 models.json 失败，仍在用上次读成功的配置"))).toBe(true);
		expect(JSON.stringify(broken)).not.toContain(BROKEN_KEY);
		expect(logs.join("\n")).not.toContain(BROKEN_KEY);

		await writeModels({ providers: { "my-proxy": proxy("model-d") } });
		expect(await listModels(client)).toEqual({ items: refs("my-proxy/model-d") });
	});

	it("用假模型启动（不读 models.json）时，列出假模型，没有问题", async () => {
		const { connect } = await startTestServer();
		const client = await connect();
		expect(await listModels(client)).toEqual({ items: refs("faux/faux-1", "faux/faux-2") });
	});
});

describe("setDreamModel", () => {
	it("选择时重新读配置，配置里删掉旧模型后仍保留选择，选错不覆盖，也不改聊天模型", async () => {
		const file = await startFileServer({ providers: { proxy: proxy("chat") } });
		const client = await file.connect();
		const dream = { provider: "proxy", modelId: "dream" };
		const original = { provider: "proxy", modelId: "chat" };
		expect((await listModels(client)).dreamModel).toBeUndefined();
		await file.writeModels({ providers: { proxy: proxy("chat", "dream") } });
		expect(okValue(await client.request({ type: "setDreamModel", model: dream }))).toBeNull();
		await file.writeModels({ providers: { proxy: proxy("chat") } });
		expect(await client.request({ type: "setDreamModel", model: dream })).toMatchObject({
			ok: false,
			error: { code: "not_found", message: "没有模型 proxy/dream" },
		});
		expect(await listModels(client)).toEqual({ items: [original], dreamModel: dream });
		await file.writeModels(BROKEN);
		expect(await listModels(client)).toMatchObject({
			items: [original],
			dreamModel: dream,
			problems: expect.any(Array),
		});
		expect(await modelOf(file.server, 1)).toEqual(original);
	});
});

describe("setModel", () => {
	it("只改这个对话的模型，推送里跟着变；其他对话不变；之后新建的对话沿用换过的模型", async () => {
		const { connect, server } = await startFileServer({ providers: { "my-proxy": proxy("model-a", "model-b") } });
		const client = await connect();
		const other = okValue<{ conversationId: number }>(await client.request({ type: "create", modelFrom: 1 }));
		okValue(await client.request({ type: "watch", conversationId: 1 }));
		await client.waitFor(() => client.views.get(1));

		expect(okValue(await setModel(client, 1, { provider: "my-proxy", modelId: "model-b" }))).toBeNull();
		await client.waitFor(() => {
			const agent = client.views.get(1)?.docs["pi.agent"] as { model?: ModelRef } | undefined;
			return agent?.model?.modelId === "model-b" ? true : undefined;
		});
		expect(await modelOf(server, 1)).toEqual({ provider: "my-proxy", modelId: "model-b" });
		expect(await modelOf(server, other.conversationId)).toEqual({ provider: "my-proxy", modelId: "model-a" });

		const created = okValue<{ conversationId: number }>(await client.request({ type: "create", modelFrom: 1 }));
		expect(await modelOf(server, created.conversationId)).toEqual({ provider: "my-proxy", modelId: "model-b" });
	});

	it("先重新读取：手工刚加的模型马上能换；没有这个对话或模型时回 not_found；文件写错时说明里提示去看 /model", async () => {
		const { connect, server, writeModels } = await startFileServer({ providers: { "my-proxy": proxy("model-a") } });
		const client = await connect();

		await writeModels({ providers: { "my-proxy": proxy("model-a", "model-c") } });
		okValue(await setModel(client, 1, { provider: "my-proxy", modelId: "model-c" }));
		expect(await modelOf(server, 1)).toEqual({ provider: "my-proxy", modelId: "model-c" });

		expect(await setModel(client, 999_999, { provider: "my-proxy", modelId: "model-a" })).toMatchObject({
			ok: false,
			error: { code: "not_found", message: "没有编号为 999999 的对话" },
		});
		expect(await setModel(client, 1, { provider: "my-proxy", modelId: "nope" })).toMatchObject({
			ok: false,
			error: { code: "not_found", message: "没有模型 my-proxy/nope" },
		});
		// 文件里没有的内置厂商也不行：只有 models.json 里的厂商才能用。
		expect(await setModel(client, 1, { provider: "deepseek", modelId: "deepseek-flash" })).toMatchObject({
			ok: false,
			error: { code: "not_found", message: "没有模型 deepseek/deepseek-flash" },
		});

		await writeModels(BROKEN);
		expect(await setModel(client, 1, { provider: "my-proxy", modelId: "model-x" })).toMatchObject({
			ok: false,
			error: { code: "not_found", message: "没有模型 my-proxy/model-x（models.json 有问题，用 /model 看看）" },
		});
		// 上次读成功的配置照常能用。
		okValue(await setModel(client, 1, { provider: "my-proxy", modelId: "model-a" }));
		expect(await modelOf(server, 1)).toEqual({ provider: "my-proxy", modelId: "model-a" });
	});

	it("换了以后的回答用新模型；正在回答时换，正在进行的回答仍用旧模型答完", async () => {
		const { faux, connect } = await startTestServer({ tokensPerSecond: 20 });
		faux.setResponses([fauxAssistantMessage("慢慢地回答。".repeat(30)), fauxAssistantMessage("换了模型以后的回答")]);
		const client = await connect();
		okValue(await client.request({ type: "watch", conversationId: 1 }));
		okValue(await client.request({ type: "submit", conversationId: 1, requestId: "r-1", text: "说点长的" }));
		await client.waitFor(() => (liveText(client.views.get(1)) !== "" ? true : undefined));

		okValue(await setModel(client, 1, { provider: "faux", modelId: "faux-2" }));
		await client.waitFor(() =>
			answerModels(client, 1).length === 1 && isIdle(client.views.get(1)) ? true : undefined,
		);
		expect(answerModels(client, 1)).toEqual(["faux-1"]);

		okValue(await client.request({ type: "submit", conversationId: 1, requestId: "r-2", text: "再说一句" }));
		await client.waitFor(() =>
			answerModels(client, 1).length === 2 && isIdle(client.views.get(1)) ? true : undefined,
		);
		expect(answerModels(client, 1)).toEqual(["faux-1", "faux-2"]);
	});

	it("重新读取后，发给厂商的请求马上用新的配置：新加的模型、新换的密钥", async () => {
		const provider = await startCaptureProvider();
		const local = (apiKey: string, ...modelIds: string[]) => ({
			providers: { local: { baseUrl: provider.baseUrl, apiKey, models: modelIds.map((id) => ({ id })) } },
		});
		const { connect, writeModels } = await startFileServer(local("test-key-old", "model-a"));
		const client = await connect();

		await writeModels(local("test-key-new", "model-a", "model-b"));
		okValue(await setModel(client, 1, { provider: "local", modelId: "model-b" }));
		okValue(await client.request({ type: "watch", conversationId: 1 }));
		okValue(await client.request({ type: "submit", conversationId: 1, requestId: "r-1", text: "你好" }));
		await vi.waitFor(() => expect(provider.requests.length).toBeGreaterThan(0), { timeout: 10_000 });
		expect(provider.requests[0]).toEqual({ authorization: "Bearer test-key-new", model: "model-b" });

		// 假厂商只回 401，不让它接着重试。
		okValue(await client.request({ type: "abort", conversationId: 1 }));
	});
});

/** 添加厂商，返回原始回应。 */
function addProvider(client: TestClient, baseUrl: string, apiKey: string, modelIds?: string[]): Promise<Result> {
	return client.request({ type: "addProvider", baseUrl, apiKey, ...(modelIds === undefined ? {} : { modelIds }) });
}

describe("resolveProvider", () => {
	it("按主机名认出内置厂商或自定义厂商；地址不对、对应多个内置厂商时回 bad_request", async () => {
		const { connect } = await startTestServer();
		const client = await connect();
		const resolve = (baseUrl: string) => client.request({ type: "resolveProvider", baseUrl });

		expect(okValue(await resolve("https://api.deepseek.com/v1"))).toEqual({ provider: "deepseek", builtin: true });
		expect(okValue(await resolve(" http://localhost:11434/v1 "))).toEqual({
			provider: "localhost:11434",
			builtin: false,
		});
		expect(await resolve("api.deepseek.com")).toMatchObject({
			ok: false,
			error: { code: "bad_request", message: "接口地址要以 http:// 或 https:// 开头" },
		});
		expect(await resolve("https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1")).toMatchObject({
			ok: false,
			error: { code: "bad_request", message: expect.stringContaining("这个地址对应多个内置厂商") },
		});
	});
});

describe("addProvider", () => {
	it("添加内置厂商和自定义厂商：写进文件，马上出现在模型列表里，能切过去；再加同一个厂商时是更新", async () => {
		const { connect, modelsPath } = await startFileServer({ providers: { "my-proxy": proxy("model-a") } });
		const client = await connect();

		expect(okValue(await addProvider(client, "https://api.deepseek.com/v1", "test-key-ds-1"))).toEqual({
			provider: "deepseek",
			created: true,
		});
		const deepseek = builtinProviders()
			.find((provider) => provider.id === "deepseek")
			?.getModels()
			.map((model) => ({ provider: "deepseek", modelId: model.id }));
		expect((await listModels(client)).items).toEqual([...refs("my-proxy/model-a"), ...(deepseek ?? [])]);

		expect(
			okValue(await addProvider(client, "https://other.example.com/v1", "test-key-other-1", ["model-x"])),
		).toEqual({ provider: "other.example.com", created: true });
		okValue(await setModel(client, 1, { provider: "other.example.com", modelId: "model-x" }));

		// 地址带着首尾空白：写进文件的是去掉空白以后的。
		expect(
			okValue(await addProvider(client, "  https://other.example.com/v1 ", "test-key-other-2", ["model-y"])),
		).toEqual({ provider: "other.example.com", created: false });
		expect(okValue(await addProvider(client, "https://api.deepseek.com", "test-key-ds-2"))).toEqual({
			provider: "deepseek",
			created: false,
		});

		const file = JSON.parse(await readFile(modelsPath, "utf8"));
		expect(Object.keys(file.providers)).toEqual(["my-proxy", "deepseek", "other.example.com"]);
		expect(file.providers.deepseek).toEqual({ apiKey: "test-key-ds-2" });
		expect(file.providers["other.example.com"]).toEqual({
			baseUrl: "https://other.example.com/v1",
			apiKey: "test-key-other-2",
			api: "openai-completions",
			models: [{ id: "model-x" }, { id: "model-y" }],
		});
	});

	it("地址不对、对应多个内置厂商、模型 ID 和厂商对不上时回 bad_request，不写文件", async () => {
		const { connect, modelsPath } = await startFileServer({ providers: { "my-proxy": proxy("model-a") } });
		const client = await connect();
		const before = await readFile(modelsPath, "utf8");
		const rejected: [Promise<Result>, string][] = [
			[addProvider(client, "api.deepseek.com", KEY), "接口地址要以 http:// 或 https:// 开头"],
			[
				addProvider(client, "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1", KEY),
				"这个地址对应多个内置厂商：qwen-token-plan、qwen-token-plan-individual，请在 models.json 里手工写明用哪一个",
			],
			[addProvider(client, "https://api.deepseek.com", KEY, ["deepseek-flash"]), "内置厂商不用填模型 ID"],
			[addProvider(client, "https://other.example.com/v1", KEY), "自定义厂商要填模型 ID"],
		];
		for (const [result, message] of rejected) {
			expect(await result).toMatchObject({ ok: false, error: { code: "bad_request", message } });
		}
		expect(await readFile(modelsPath, "utf8")).toBe(before);
	});

	it("models.json 写错时回 invalid_config，说明里列出问题，不写入", async () => {
		const { connect, writeModels, modelsPath } = await startFileServer({
			providers: { "my-proxy": proxy("model-a") },
		});
		const client = await connect();
		await writeModels(BROKEN);
		const before = await readFile(modelsPath, "utf8");
		expect(await addProvider(client, "https://api.deepseek.com", KEY)).toMatchObject({
			ok: false,
			error: {
				code: "invalid_config",
				message: "models.json 有问题，先改好再添加：\n  /providers/my-proxy/api：取值不对",
			},
		});
		expect(await readFile(modelsPath, "utf8")).toBe(before);
	});

	it("用假模型启动（不读 models.json）时不能添加，回 unavailable", async () => {
		const { connect } = await startTestServer();
		const client = await connect();
		expect(await addProvider(client, "https://api.deepseek.com", KEY)).toMatchObject({
			ok: false,
			error: { code: "unavailable" },
		});
	});

	it("密钥不出现在后端日志和任何回应里：成功、地址不对、文件写错都一样", async () => {
		const secret = "test-key-must-not-leak";
		const { connect, writeModels, logs } = await startFileServer({ providers: { "my-proxy": proxy("model-a") } });
		const client = await connect();
		okValue(await addProvider(client, "https://api.deepseek.com", secret));
		okValue(await addProvider(client, "https://other.example.com/v1", secret, ["model-x"]));
		await listModels(client);
		await addProvider(client, "not a url", secret);
		await addProvider(client, "https://api.deepseek.com", secret, ["x"]);
		await writeModels(BROKEN);
		await addProvider(client, "https://api.deepseek.com", secret);
		await listModels(client);

		expect(client.messages.length).toBeGreaterThan(0);
		expect(JSON.stringify(client.messages)).not.toContain(secret);
		expect(logs.join("\n")).not.toContain(secret);
	});

	it("添加以后，发给厂商的请求马上用新加的模型和密钥", async () => {
		const provider = await startCaptureProvider();
		const { connect } = await startFileServer({ providers: { "my-proxy": proxy("model-a") } });
		const client = await connect();
		const added = okValue<ResultValue["addProvider"]>(
			await addProvider(client, provider.baseUrl, "test-key-added", ["model-z"]),
		);
		expect(added.provider).toMatch(/^127\.0\.0\.1:\d+$/);
		okValue(await setModel(client, 1, { provider: added.provider, modelId: "model-z" }));
		okValue(await client.request({ type: "watch", conversationId: 1 }));
		okValue(await client.request({ type: "submit", conversationId: 1, requestId: "r-1", text: "你好" }));
		await vi.waitFor(() => expect(provider.requests.length).toBeGreaterThan(0), { timeout: 10_000 });
		expect(provider.requests[0]).toEqual({ authorization: "Bearer test-key-added", model: "model-z" });
		okValue(await client.request({ type: "abort", conversationId: 1 }));
	});
});
