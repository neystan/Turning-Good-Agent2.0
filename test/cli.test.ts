import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
// 虚构的令牌。
const TOKEN = "test-token-for-cli";
const DEFAULTS = { server: "ws://127.0.0.1:7420", currentConversation: 1 };

/** 临时的主目录：子进程的 ~ 指向这里，不碰开发者自己的 ~/.tgagent。 */
let home: string;
/** 子进程默认使用的配置文件。 */
let defaultConfig: string;

beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "tga-cli-"));
	defaultConfig = join(home, ".tgagent", "cli", "config.json");
});

afterEach(async () => {
	await rm(home, { recursive: true, force: true, maxRetries: 3 });
});

/** 在子进程里运行 tga cli，工作目录默认是测试进程的。标准输入输出都是管道，不是终端。 */
function runCli(args: readonly string[] = [], cwd?: string) {
	const result = spawnSync(process.execPath, [MAIN, "cli", ...args], {
		cwd,
		encoding: "utf8",
		// 万一界面意外打开，子进程不会自己结束，到时强行结束它。
		timeout: 30_000,
		// Windows 上 os.homedir() 读 USERPROFILE，其他系统读 HOME。
		env: { ...process.env, HOME: home, USERPROFILE: home },
	});
	return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** 在临时主目录里放好文件。 */
async function put(path: string, content: string): Promise<void> {
	await mkdir(join(home, path, ".."), { recursive: true });
	await writeFile(join(home, path), content);
}

/** 读出临时主目录里的 JSON 文件。 */
async function readJson(path: string): Promise<unknown> {
	return JSON.parse(await readFile(join(home, path), "utf8"));
}

describe("tga cli", () => {
	it("--help 显示用法、按键、命令和选项，退出码 0", () => {
		const { status, stdout, stderr } = runCli(["--help"]);
		expect(status).toBe(0);
		expect(stdout).toContain("用法：tga cli");
		expect(stdout).toContain("Ctrl+C");
		for (const command of ["/new", "/list", "/switch [编号]", "/model ", "/model 厂商/模型", "/model add"]) {
			expect(stdout).toContain(command);
		}
		expect(stdout).toContain("/model dream off 关闭所有对话的记忆整理，保留已有记忆");
		expect(stdout).toContain("/model dream     选择所有对话共用的记忆整理模型，不改变聊天模型");
		// 命令要按行查，确保每个命令都有独立的说明。
		expect(stdout).toMatch(/^ {2}\/usage +看用量/mu);
		expect(stdout).toMatch(/^ {2}\/tasks +看后台在干什么/mu);
		expect(stdout).toMatch(/^ {2}\/mcp +重载后端 mcp.json/mu);
		expect(stdout).toContain("配置格式有误时原有权限仍在");
		expect(stdout).toContain("--config <文件>");
		expect(stderr).toBe("");
	}, 30_000);

	it("参数不对：说明问题并显示用法，退出码 1", () => {
		const { status, stderr } = runCli(["--bogus"]);
		expect(status).toBe(1);
		expect(stderr).toContain("参数有误：");
		expect(stderr).toContain("用法：tga cli");
	}, 30_000);

	it("配置文件有问题：只打印说明和正确写法，没有调用栈，退出码 1", async () => {
		await put(".tgagent/cli/config.json", JSON.stringify({ server: "ws://", token: TOKEN, currentConversation: 1 }));
		const { status, stderr } = runCli();
		expect(status).toBe(1);
		expect(stderr).toContain(`配置文件有问题：${defaultConfig}`);
		expect(stderr).toContain("/server：不是合法的地址");
		expect(stderr).toContain("正确的写法：");
		expect(stderr).not.toMatch(/\n\s+at /);
		expect(stderr).not.toContain(TOKEN);
	}, 30_000);

	it.each([
		["--config 指向文件夹", ["--config", "."]],
		["--config 是空路径，按当前目录算", ["--config", ""]],
	])(
		"配置文件读不了（%s）：只打印说明，没有调用栈，退出码 1",
		(_name, args) => {
			const { status, stderr } = runCli(args, home);
			expect(status).toBe(1);
			expect(stderr).toContain(`配置文件有问题：${home}`);
			expect(stderr).toContain("读不了这个文件（EISDIR）");
			expect(stderr).not.toMatch(/\n\s+at /);
		},
		30_000,
	);

	it("配置文件不存在：用默认值新建，说明令牌要自己填；本机后端的令牌不会被复制进来，退出码 1", async () => {
		await put(".tgagent/server/token", `${TOKEN}\n`);
		const { status, stderr } = runCli();
		expect(status).toBe(1);
		expect(stderr).toContain(`${defaultConfig} 里没有 token。`);
		expect(stderr).toContain("~/.tgagent/server/token");
		expect(stderr).not.toContain(TOKEN);
		expect(await readJson(".tgagent/cli/config.json")).toEqual(DEFAULTS);
	}, 30_000);

	it("配置齐全但不在终端里运行：拒绝打开界面，配置文件不变，退出码 1", async () => {
		const config = { ...DEFAULTS, token: TOKEN };
		await put(".tgagent/cli/config.json", JSON.stringify(config));
		const { status, stderr } = runCli();
		expect(status).toBe(1);
		expect(stderr).toBe("tga cli 需要在终端里运行。\n");
		expect(await readJson(".tgagent/cli/config.json")).toEqual(config);
	}, 30_000);

	it("--config：用给定的配置文件，不读也不新建默认的那个", async () => {
		const cloud = { server: "ws://127.0.0.1:17420", token: TOKEN, currentConversation: 7 };
		await put("cloud.json", JSON.stringify(cloud));
		const { status, stderr } = runCli(["--config", join(home, "cloud.json")]);
		expect(status).toBe(1);
		expect(stderr).toBe("tga cli 需要在终端里运行。\n");
		expect(await readJson("cloud.json")).toEqual(cloud);
		await expect(stat(defaultConfig)).rejects.toMatchObject({ code: "ENOENT" });
	}, 30_000);

	it("--config 的相对路径按当前目录算：文件不存在时在那里用默认值新建", async () => {
		const { status, stderr } = runCli(["--config", "local.json"], home);
		expect(status).toBe(1);
		// 报错里写的是转成绝对路径以后的。
		expect(stderr).toContain(`${join(home, "local.json")} 里没有 token。`);
		expect(await readJson("local.json")).toEqual(DEFAULTS);
		await expect(stat(defaultConfig)).rejects.toMatchObject({ code: "ENOENT" });
	}, 30_000);
});
