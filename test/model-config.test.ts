import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fileModelConfig, fixedModelConfig, type ModelConfig } from "../src/server/model-config.ts";
import { type ProviderEntry, readModels } from "../src/server/models.ts";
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

/** 写一份不是 UTF-8 的 models.json：模型名用 GBK 写成"中文"（d6 d0 ce c4），其余是 ASCII。返回写进去的字节。 */
async function writeGbkModels(apiKey: string): Promise<Buffer> {
	const json = JSON.stringify({
		providers: { "my-proxy": { ...proxy(apiKey), models: [{ id: "m", name: "NAME" }] } },
	});
	const [head = "", tail = ""] = json.split("NAME");
	const bytes = Buffer.concat([Buffer.from(head), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), Buffer.from(tail)]);
	await writeFile(path, bytes);
	return bytes;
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

	it("读到不是 UTF-8 的文件：报告问题，继续用上次读成功的那份，日志写一行", async () => {
		await writeModels({ providers: { "my-proxy": proxy(KEY_A, "model-a") } });
		const { config, initial, logs } = await openConfig();

		await writeGbkModels(KEY_B);
		expect(await config.reload()).toEqual({ problems: ["不是 UTF-8 编码，要存成 UTF-8"] });
		expect(config.current()).toBe(initial);
		expect(logs).toEqual(["重新读取 models.json 失败，仍在用上次读成功的配置：\n  不是 UTF-8 编码，要存成 UTF-8"]);
	});
});

describe("fileModelConfig：添加厂商", () => {
	/** 一个自定义厂商的写入内容。 */
	function customEntry(provider: string, apiKey: string, ...modelIds: string[]): ProviderEntry {
		return { provider, builtin: false, baseUrl: `https://${provider}/v1`, apiKey, modelIds };
	}

	/** 调用 add；固定的模型配置才没有它。 */
	function add(config: ModelConfig, entry: ProviderEntry) {
		if (config.add === undefined) throw new Error("应当能添加");
		return config.add(entry);
	}

	it("写进文件：两格缩进、末尾换行，新厂商在最后；写好后不用重新读取就能用，新密钥生效；不留下临时文件", async () => {
		await writeModels({ providers: { "my-proxy": proxy(KEY_A, "model-a") } });
		const { config } = await openConfig();

		expect(await add(config, customEntry("other.example.com", KEY_B, "model-x"))).toEqual({
			ok: true,
			created: true,
		});
		const expected = {
			providers: {
				"my-proxy": proxy(KEY_A, "model-a"),
				"other.example.com": {
					baseUrl: "https://other.example.com/v1",
					apiKey: KEY_B,
					api: "openai-completions",
					models: [{ id: "model-x" }],
				},
			},
		};
		expect(await readFile(path, "utf8")).toBe(`${JSON.stringify(expected, null, 2)}\n`);
		expect(names(config)).toEqual(["my-proxy/model-a", "other.example.com/model-x"]);
		expect((await config.current().getAuth("other.example.com"))?.auth.apiKey).toBe(KEY_B);
		expect(await readdir(dir)).toEqual(["models.json"]);

		// 再写一次同一个厂商：不是新加的，换成新密钥。
		expect(await add(config, customEntry("other.example.com", KEY_A, "model-y"))).toEqual({
			ok: true,
			created: false,
		});
		expect(names(config)).toEqual(["my-proxy/model-a", "other.example.com/model-x", "other.example.com/model-y"]);
		expect((await config.current().getAuth("other.example.com"))?.auth.apiKey).toBe(KEY_A);
	});

	it.skipIf(process.platform === "win32")("写出的文件只有自己能读写（0600；Windows 上不起作用）", async () => {
		await writeModels({ providers: { "my-proxy": proxy(KEY_A, "model-a") } });
		const { config } = await openConfig();
		await add(config, customEntry("other.example.com", KEY_B, "model-x"));
		expect((await stat(path)).mode & 0o777).toBe(0o600);
	});

	it("文件写错时不写入，返回问题列表；文件和当前的配置都不变", async () => {
		await writeModels({ providers: { "my-proxy": proxy(KEY_A, "model-a") } });
		const { config, initial } = await openConfig();
		await writeModels({ providers: { "my-proxy": { ...proxy(KEY_A, "model-a"), api: "anthropic-messages" } } });
		const before = await readFile(path, "utf8");

		expect(await add(config, customEntry("other.example.com", KEY_B, "model-x"))).toEqual({
			ok: false,
			problems: ["/providers/my-proxy/api：取值不对"],
		});
		expect(await readFile(path, "utf8")).toBe(before);
		expect(config.current()).toBe(initial);
	});

	it("文件不是 UTF-8 时不写入：返回问题，文件逐字节不变，不会把原来的字节写成乱码", async () => {
		await writeModels({ providers: { "my-proxy": proxy(KEY_A, "model-a") } });
		const { config, initial } = await openConfig();
		const before = await writeGbkModels(KEY_A);

		expect(await add(config, customEntry("other.example.com", KEY_B, "model-x"))).toEqual({
			ok: false,
			problems: ["不是 UTF-8 编码，要存成 UTF-8"],
		});
		expect(await readFile(path)).toEqual(before);
		expect(config.current()).toBe(initial);
	});

	it("要写入的内容通不过检查时不写，抛出错误，说明里不带密钥", async () => {
		await writeModels({ providers: { "my-proxy": proxy(KEY_A, "model-a") } });
		const { config, initial } = await openConfig();
		const before = await readFile(path, "utf8");
		// 正常情况下认地址时就挡住了：内置厂商的 ID 当成自定义厂商写，会通不过"内置厂商只能写 apiKey"。
		const error = await add(config, customEntry("deepseek", KEY_B, "model-x")).then(
			() => undefined,
			(e: unknown) => e as Error,
		);
		expect(error?.message).toContain(
			"要写入的 models.json 没通过检查：/providers/deepseek/baseUrl：内置厂商只能写 apiKey",
		);
		expect(error?.message).not.toContain(KEY_B);
		expect(await readFile(path, "utf8")).toBe(before);
		expect(config.current()).toBe(initial);
	});

	it("同时添加两个厂商：排队依次写，两个都写进文件", async () => {
		await writeModels({ providers: { "my-proxy": proxy(KEY_A, "model-a") } });
		const { config } = await openConfig();
		await Promise.all([
			add(config, customEntry("one.example.com", KEY_B, "model-1")),
			add(config, customEntry("two.example.com", KEY_B, "model-2")),
		]);
		const read = await readModels(path);
		if (!read.ok) throw new Error("应当读取成功");
		expect(Object.keys(read.json.providers)).toEqual(["my-proxy", "one.example.com", "two.example.com"]);
		expect(names(config)).toEqual(["my-proxy/model-a", "one.example.com/model-1", "two.example.com/model-2"]);
	});

	it("添加和重新读取同时进行：排在添加后面的重新读取读到的是写好的文件", async () => {
		await writeModels({ providers: { "my-proxy": proxy(KEY_A, "model-a") } });
		const { config } = await openConfig();
		await Promise.all([add(config, customEntry("one.example.com", KEY_B, "model-1")), config.reload()]);
		expect(names(config)).toEqual(["my-proxy/model-a", "one.example.com/model-1"]);
	});
});

describe("fixedModelConfig", () => {
	it("一直是传入的那份，重新读取什么都不做，也不能添加", async () => {
		const { models } = fauxModels();
		const config = fixedModelConfig(models);
		expect(await config.reload()).toEqual({});
		expect(config.current()).toBe(models);
		expect(config.add).toBeUndefined();
	});
});
