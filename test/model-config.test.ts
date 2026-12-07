import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fileModelConfig, fixedModelConfig, type ModelConfig } from "../src/server/model-config.ts";
import { readModels } from "../src/server/models.ts";
import { fauxModels } from "./fixtures/faux-models.ts";

// 全部是虚构的密钥。
const KEY_A = "test-key-config-a";
const KEY_B = "test-key-config-b";

let dir: string;
let path: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "tga-model-config-"));
	path = join(dir, "models.json");
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

/** 一个自定义厂商：虚构的地址，给定的密钥和模型。 */
function proxy(apiKey: string, ...modelIds: string[]) {
	return { baseUrl: "https://proxy.example.com/v1", apiKey, models: modelIds.map((id) => ({ id })) };
}

/** 把一个值写成 models.json。 */
function writeModels(value: unknown): Promise<void> {
	return writeFile(path, JSON.stringify(value, null, 2));
}

/** 像启动时一样读一次 models.json，用读到的那份建模型配置，并收集它写的日志。 */
async function openConfig() {
	const read = await readModels(path);
	if (!read.ok) throw new Error(`应当读取成功：${read.problems.join("；")}`);
	const logs: string[] = [];
	return { config: fileModelConfig(path, read.models, (line) => logs.push(line)), initial: read.models, logs };
}

/** 当前配置里的对话模型，写成"厂商/模型"。 */
function names(config: ModelConfig): string[] {
	return config
		.current()
		.getModels()
		.map((model) => `${model.provider}/${model.id}`);
}

describe("fileModelConfig", () => {
	it("重新读取成功：整份换上新的，新密钥生效；原来那份不被改动", async () => {
		await writeModels({ providers: { "my-proxy": proxy(KEY_A, "model-a") } });
		const { config, initial, logs } = await openConfig();
		expect(config.current()).toBe(initial);

		await writeModels({ providers: { "my-proxy": proxy(KEY_B, "model-a", "model-b") } });
		expect(await config.reload()).toEqual({});
		expect(names(config)).toEqual(["my-proxy/model-a", "my-proxy/model-b"]);
		expect((await config.current().getAuth("my-proxy"))?.auth.apiKey).toBe(KEY_B);
		// 原来那份不变：正在进行的请求拿着它，不受影响。
		expect(initial.getModels().map((model) => model.id)).toEqual(["model-a"]);
		expect((await initial.getAuth("my-proxy"))?.auth.apiKey).toBe(KEY_A);
		expect(logs).toEqual([]);
	});

	it("读到写错的文件：继续用上次读成功的那份，返回问题列表，日志写一行，不带密钥；改好后再读就换上", async () => {
		await writeModels({ providers: { "my-proxy": proxy(KEY_A, "model-a") } });
		const { config, initial, logs } = await openConfig();

		await writeModels({ providers: { "my-proxy": { ...proxy(KEY_B, "model-b"), api: "anthropic-messages" } } });
		expect(await config.reload()).toEqual({ problems: ["/providers/my-proxy/api：取值不对"] });
		expect(config.current()).toBe(initial);
		expect(logs).toEqual([
			"重新读取 models.json 失败，仍在用上次读成功的配置：\n  /providers/my-proxy/api：取值不对",
		]);

		// 文件被删掉也一样。
		await rm(path);
		expect(await config.reload()).toEqual({ problems: ["找不到这个文件"] });
		expect(config.current()).toBe(initial);
		expect(logs).toHaveLength(2);
		expect(logs.join("\n")).not.toContain(KEY_B);

		await writeModels({ providers: { "my-proxy": proxy(KEY_B, "model-b") } });
		expect(await config.reload()).toEqual({});
		expect(names(config)).toEqual(["my-proxy/model-b"]);
	});
});

describe("fixedModelConfig", () => {
	it("一直是传入的那份，重新读取什么都不做", async () => {
		const { models } = fauxModels();
		const config = fixedModelConfig(models);
		expect(await config.reload()).toEqual({});
		expect(config.current()).toBe(models);
	});
});
