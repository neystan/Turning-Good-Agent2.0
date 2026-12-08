import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, loadCliConfig, saveCurrentConversation } from "../src/cli/config.ts";

// 全部是虚构的令牌。
const SERVER_TOKEN = "test-token-from-server";
const CONFIG_TOKEN = "test-token-in-config";

let root: string;
let cliDir: string;
let configPath: string;
let serverTokenPath: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "tga-config-"));
	cliDir = join(root, "cli");
	configPath = join(cliDir, "config.json");
	serverTokenPath = join(root, "server", "token");
	await mkdir(join(root, "server"));
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

/** 读出保存在磁盘上的 config.json。 */
async function savedConfig(): Promise<unknown> {
	return JSON.parse(await readFile(configPath, "utf8"));
}

/** 读取配置，确认它被拒绝，返回错误。 */
async function loadError(): Promise<ConfigError> {
	const error = await loadCliConfig(cliDir, serverTokenPath).then(
		() => undefined,
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(ConfigError);
	return error as ConfigError;
}

describe("loadCliConfig", () => {
	it("config.json 不存在时用默认值创建，并从本机后端复制令牌（去掉首尾空白）", async () => {
		await writeFile(serverTokenPath, `  ${SERVER_TOKEN}\n`);
		const config = await loadCliConfig(cliDir, serverTokenPath);
		expect(config).toEqual({ server: "ws://127.0.0.1:7420", currentConversation: 1, token: SERVER_TOKEN });
		expect(await savedConfig()).toEqual(config);
	});

	it("配置里已有令牌时照用，不再复制", async () => {
		await mkdir(cliDir);
		const existing = { server: "wss://example.com/tga", token: CONFIG_TOKEN, currentConversation: 3 };
		await writeFile(configPath, JSON.stringify(existing));
		await writeFile(serverTokenPath, SERVER_TOKEN);
		expect(await loadCliConfig(cliDir, serverTokenPath)).toEqual(existing);
		expect(await savedConfig()).toEqual(existing);
	});

	it("配置里没有令牌、本机后端也没有令牌文件时，提示先启动一次 tga serve", async () => {
		const error = await loadError();
		expect(error.message).toBe(
			`没有找到访问令牌（${serverTokenPath}）：先在这台电脑上启动一次 tga serve，再打开 tga cli`,
		);
		// 配置文件已经用默认值创建，令牌留空，下次再复制。
		expect(await savedConfig()).toEqual({ server: "ws://127.0.0.1:7420", currentConversation: 1 });

		await writeFile(serverTokenPath, " \n");
		expect((await loadError()).message).toContain("先在这台电脑上启动一次 tga serve");
	});

	it("接受开头带 BOM 的文件", async () => {
		await mkdir(cliDir);
		const existing = { server: "ws://127.0.0.1:7420", token: CONFIG_TOKEN, currentConversation: 1 };
		await writeFile(configPath, `\uFEFF${JSON.stringify(existing)}`);
		expect(await loadCliConfig(cliDir, serverTokenPath)).toEqual(existing);
	});

	it("不是合法的 JSON：给出行号和列号，不带出错位置附近的令牌", async () => {
		await mkdir(cliDir);
		await writeFile(configPath, `{\n  "token": "${CONFIG_TOKEN}" "server": 1\n}`);
		const { message } = await loadError();
		expect(message).toContain(`config.json 有问题：${configPath}`);
		expect(message).toMatch(/不是合法的 JSON（第 2 行第 \d+ 列附近）/);
		expect(message).toContain("正确的写法：");
		expect(message).not.toContain(CONFIG_TOKEN);
	});

	const rejected: [string, unknown, string][] = [
		["文件内容不是对象", [], "文件内容必须是一个 JSON 对象"],
		["缺少 server", { currentConversation: 1 }, "/server：缺少这个字段"],
		[
			"server 不是 ws 地址",
			{ server: "http://127.0.0.1:7420", currentConversation: 1 },
			"/server：必须以 ws:// 或 wss:// 开头",
		],
		["server 不是完整的地址", { server: "ws://", currentConversation: 1 }, "/server：不是合法的地址"],
		["server 带着 #", { server: "ws://127.0.0.1:7420/#a", currentConversation: 1 }, "/server：不是合法的地址"],
		["令牌为空", { server: "ws://127.0.0.1:7420", token: "", currentConversation: 1 }, "/token：不能为空"],
		[
			"当前对话不是正整数",
			{ server: "ws://127.0.0.1:7420", currentConversation: 0 },
			"/currentConversation：必须是正整数",
		],
		[
			"不认识的字段",
			{ server: "ws://127.0.0.1:7420", currentConversation: 1, theme: "dark" },
			"/theme：不认识的字段",
		],
	];

	it.each(rejected)("%s：说明问题，附上文件路径和正确写法", async (_name, value, problem) => {
		await mkdir(cliDir);
		await writeFile(configPath, JSON.stringify(value));
		const { message } = await loadError();
		expect(message).toContain(`config.json 有问题：${configPath}`);
		expect(message).toContain(`  ${problem}`);
		expect(message).toContain("正确的写法：");
	});

	it("报错里不带令牌的值", async () => {
		await mkdir(cliDir);
		await writeFile(configPath, JSON.stringify({ server: 1, token: CONFIG_TOKEN, currentConversation: 1 }));
		const { message } = await loadError();
		expect(message).toContain("/server：类型不对");
		expect(message).not.toContain(CONFIG_TOKEN);
	});
});

describe("saveCurrentConversation", () => {
	it("只换掉 currentConversation，其他字段照旧；写回后再读出来就是新的对话", async () => {
		await writeFile(serverTokenPath, SERVER_TOKEN);
		const config = await loadCliConfig(cliDir, serverTokenPath);

		await saveCurrentConversation(cliDir, config, 41);
		expect(await savedConfig()).toEqual({
			server: "ws://127.0.0.1:7420",
			token: SERVER_TOKEN,
			currentConversation: 41,
		});
		expect(await loadCliConfig(cliDir, serverTokenPath)).toEqual({ ...config, currentConversation: 41 });
	});
});
