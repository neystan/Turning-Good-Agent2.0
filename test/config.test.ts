import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, conversationSaver, loadCliConfig, saveCurrentConversation } from "../src/cli/config.ts";

// 全部是虚构的令牌。
const CONFIG_TOKEN = "test-token-in-config";
const EDITED_TOKEN = "test-token-edited-by-hand";

let root: string;
let cliDir: string;
let configPath: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "tga-config-"));
	cliDir = join(root, "cli");
	configPath = join(cliDir, "config.json");
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

/** 读出保存在磁盘上的配置文件。 */
async function savedConfig(path = configPath): Promise<unknown> {
	return JSON.parse(await readFile(path, "utf8"));
}

/** 在 configPath 放好内容是 value 的配置文件。 */
async function putConfig(value: unknown): Promise<void> {
	await mkdir(cliDir, { recursive: true });
	await writeFile(configPath, typeof value === "string" ? value : JSON.stringify(value));
}

/** 读取配置，确认它被拒绝，返回错误。 */
async function loadError(path = configPath): Promise<ConfigError> {
	const error = await loadCliConfig(path).then(
		() => undefined,
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(ConfigError);
	return error as ConfigError;
}

describe("loadCliConfig", () => {
	it("配置文件不存在：用默认值新建（上层目录一起建），没有 token，说明去哪里找令牌", async () => {
		const nested = join(root, "a", "b", "local.json");
		const { message } = await loadError(nested);
		expect(message).toBe(
			`${nested} 里没有 token。\n把后端数据目录里 token 文件的内容填进去，再打开 tga cli：本机的后端在 ~/.tgagent/server/token，服务器上的见 deploy/README.md。`,
		);
		expect(await savedConfig(nested)).toEqual({ server: "ws://127.0.0.1:7420", currentConversation: 1 });
		// 经临时文件写入，不留下临时文件。
		expect(await readdir(join(root, "a", "b"))).toEqual(["local.json"]);
	});

	it("已有配置但没有 token：同样报错，文件不变，不从任何地方复制令牌", async () => {
		// 本机后端的令牌文件就在默认的位置旁边，也不会被复制。
		await mkdir(join(root, "server"));
		await writeFile(join(root, "server", "token"), "test-token-local-server");
		const existing = { server: "ws://127.0.0.1:17420", currentConversation: 5 };
		await putConfig(existing);
		expect((await loadError()).message).toContain(`${configPath} 里没有 token。`);
		expect(await savedConfig()).toEqual(existing);
	});

	it("配置里有 token 时照用", async () => {
		const existing = { server: "wss://example.com/tga", token: CONFIG_TOKEN, currentConversation: 3 };
		await putConfig(existing);
		expect(await loadCliConfig(configPath)).toEqual(existing);
		expect(await savedConfig()).toEqual(existing);
	});

	it("接受开头带 BOM 的文件", async () => {
		const existing = { server: "ws://127.0.0.1:7420", token: CONFIG_TOKEN, currentConversation: 1 };
		await putConfig(`\uFEFF${JSON.stringify(existing)}`);
		expect(await loadCliConfig(configPath)).toEqual(existing);
	});

	it("不是合法的 JSON：给出行号和列号，不带出错位置附近的令牌", async () => {
		await putConfig(`{\n  "token": "${CONFIG_TOKEN}" "server": 1\n}`);
		const { message } = await loadError();
		expect(message).toContain(`配置文件有问题：${configPath}`);
		expect(message).toMatch(/不是合法的 JSON（第 2 行第 \d+ 列附近）/);
		expect(message).toContain("正确的写法：");
		expect(message).toContain("token 是后端数据目录里 token 文件的内容");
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
		await putConfig(value);
		const { message } = await loadError();
		expect(message).toContain(`配置文件有问题：${configPath}`);
		expect(message).toContain(`  ${problem}`);
		expect(message).toContain("正确的写法：");
	});

	it("报错里不带令牌的值", async () => {
		await putConfig({ server: 1, token: CONFIG_TOKEN, currentConversation: 1 });
		const { message } = await loadError();
		expect(message).toContain("/server：类型不对");
		expect(message).not.toContain(CONFIG_TOKEN);
	});

	it("读不了（比如路径是个文件夹）：只给错误代号，附上文件路径和正确写法", async () => {
		await mkdir(configPath, { recursive: true });
		const { message } = await loadError();
		expect(message).toContain(`配置文件有问题：${configPath}`);
		expect(message).toContain("  读不了这个文件（EISDIR）");
		expect(message).toContain("正确的写法：");
	});
});

describe("saveCurrentConversation", () => {
	it("只换掉 currentConversation，其他字段用文件里现在的：CLI 开着时手工改的 server 和 token 不会被改回去", async () => {
		await putConfig({ server: "ws://127.0.0.1:7420", token: CONFIG_TOKEN, currentConversation: 1 });
		await loadCliConfig(configPath);
		// CLI 开着时，开发者手工改了地址和令牌。
		await putConfig({ server: "ws://127.0.0.1:17420", token: EDITED_TOKEN, currentConversation: 1 });

		await saveCurrentConversation(configPath, 41);
		expect(await savedConfig()).toEqual({
			server: "ws://127.0.0.1:17420",
			token: EDITED_TOKEN,
			currentConversation: 41,
		});
		expect(await loadCliConfig(configPath)).toEqual({
			server: "ws://127.0.0.1:17420",
			token: EDITED_TOKEN,
			currentConversation: 41,
		});
	});

	it("写入经过临时文件：不留下临时文件；写完的文件只有自己能读写（Windows 上不测权限）", async () => {
		await putConfig({ server: "ws://127.0.0.1:7420", token: CONFIG_TOKEN, currentConversation: 1 });
		await saveCurrentConversation(configPath, 2);
		expect(await readdir(cliDir)).toEqual(["config.json"]);
		if (process.platform !== "win32") expect((await stat(configPath)).mode & 0o777).toBe(0o600);
	});

	it("文件写错了：不写，抛出一句简短的原因，文件原样不变", async () => {
		const broken = `{ "server": "ws://127.0.0.1:7420", "token": "${CONFIG_TOKEN}",`;
		await putConfig(broken);
		await expect(saveCurrentConversation(configPath, 41)).rejects.toThrow(`${configPath} 有问题`);
		expect(await readFile(configPath, "utf8")).toBe(broken);
	});

	it("读不了（比如路径是个文件夹）：不写，和写错了一样说有问题", async () => {
		await mkdir(configPath, { recursive: true });
		await expect(saveCurrentConversation(configPath, 41)).rejects.toThrow(`${configPath} 有问题`);
		expect((await stat(configPath)).isDirectory()).toBe(true);
	});

	it("文件不见了：不写，说明找不到", async () => {
		await expect(saveCurrentConversation(configPath, 41)).rejects.toThrow(`找不到 ${configPath}`);
		await expect(stat(configPath)).rejects.toMatchObject({ code: "ENOENT" });
	});
});

describe("conversationSaver", () => {
	it("几次写回排队，按顺序完成；idle() 等排着的都写完，文件里留下的是最新的当前对话", async () => {
		await putConfig({ server: "ws://127.0.0.1:7420", token: CONFIG_TOKEN, currentConversation: 1 });
		const saver = conversationSaver(configPath);
		const finished: number[] = [];
		const saves = [41, 42, 43].map((id) => saver.save(id).then(() => finished.push(id)));
		await saver.idle();
		expect(await savedConfig()).toMatchObject({ currentConversation: 43 });
		await Promise.all(saves);
		expect(finished).toEqual([41, 42, 43]);
		expect(await readdir(cliDir)).toEqual(["config.json"]);
	});

	it("一次写回失败只影响它自己：idle() 照常结束，之后的写回照常进行", async () => {
		await putConfig("不是 JSON");
		const saver = conversationSaver(configPath);
		await expect(saver.save(5)).rejects.toThrow(`${configPath} 有问题`);
		await expect(saver.idle()).resolves.toBeUndefined();
		// 开发者把文件改好了。
		await putConfig({ server: "ws://127.0.0.1:7420", token: CONFIG_TOKEN, currentConversation: 1 });
		await saver.save(6);
		expect(await savedConfig()).toMatchObject({ currentConversation: 6 });
	});
});
