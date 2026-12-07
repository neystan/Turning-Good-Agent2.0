// 单独一个文件：这里把 node:fs/promises 的 rename 换成可以控制失败的版本，不影响其他测试文件。
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fileModelConfig, type ModelConfig } from "../src/server/model-config.ts";
import { type ProviderEntry, readModels } from "../src/server/models.ts";

/** 打开时，下一次改名替换失败（模拟 Windows 上 models.json 被别的程序占着之类的情况）。 */
const failRename = vi.hoisted(() => ({ enabled: false }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		rename: async (...args: Parameters<typeof actual.rename>) => {
			if (failRename.enabled) throw Object.assign(new Error("模拟的改名失败"), { code: "EPERM" });
			return actual.rename(...args);
		},
	};
});

// 全部是虚构的密钥。
const KEY = "test-key-write-failure";

let dir: string;
let path: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "tga-write-failure-"));
	path = join(dir, "models.json");
});

afterEach(async () => {
	failRename.enabled = false;
	await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

/** 一个自定义厂商的写入内容。 */
function customEntry(provider: string, ...modelIds: string[]): ProviderEntry {
	return { provider, builtin: false, baseUrl: `https://${provider}/v1`, apiKey: KEY, modelIds };
}

/** 调用 add；固定的模型配置才没有它。 */
function add(config: ModelConfig, entry: ProviderEntry) {
	if (config.add === undefined) throw new Error("应当能添加");
	return config.add(entry);
}

it("改名替换失败：删掉临时文件，原文件和当前的配置都不变，错误抛出去；之后还能正常添加", async () => {
	const original = {
		providers: { "my-proxy": { baseUrl: "https://proxy.example.com/v1", apiKey: KEY, models: [{ id: "a" }] } },
	};
	await writeFile(path, JSON.stringify(original, null, 2));
	const read = await readModels(path);
	if (!read.ok) throw new Error("应当读取成功");
	const config = fileModelConfig(path, read.models, () => {});
	const before = await readFile(path, "utf8");

	failRename.enabled = true;
	const error = await add(config, customEntry("one.example.com", "model-1")).then(
		() => undefined,
		(e: unknown) => e,
	);
	failRename.enabled = false;
	expect(error).toMatchObject({ code: "EPERM" });
	expect(await readdir(dir)).toEqual(["models.json"]);
	expect(await readFile(path, "utf8")).toBe(before);
	expect(config.current()).toBe(read.models);

	// 排队没有卡住：上一件失败了，下一件照常做。
	expect(await add(config, customEntry("two.example.com", "model-2"))).toEqual({ ok: true, created: true });
	expect(
		config
			.current()
			.getModels()
			.map((model) => model.provider),
	).toEqual(["my-proxy", "two.example.com"]);
});
