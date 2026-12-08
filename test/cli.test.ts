import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
// 虚构的令牌。
const TOKEN = "test-token-for-cli";

/** 临时的主目录：子进程的 ~ 指向这里，不碰开发者自己的 ~/.tgagent。 */
let home: string;

beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "tga-cli-"));
});

afterEach(async () => {
	await rm(home, { recursive: true, force: true, maxRetries: 3 });
});

/** 在子进程里运行 tga cli。标准输入输出都是管道，不是终端。 */
function runCli(...args: string[]) {
	const result = spawnSync(process.execPath, [MAIN, "cli", ...args], {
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

describe("tga cli", () => {
	it("--help 显示用法、按键和命令，退出码 0", () => {
		const { status, stdout, stderr } = runCli("--help");
		expect(status).toBe(0);
		expect(stdout).toContain("用法：tga cli");
		expect(stdout).toContain("Ctrl+C");
		for (const command of ["/new", "/list", "/switch [编号]", "/model ", "/model 厂商/模型", "/model add"]) {
			expect(stdout).toContain(command);
		}
		expect(stderr).toBe("");
	}, 30_000);

	it("参数不对：说明问题并显示用法，退出码 1", () => {
		const { status, stderr } = runCli("--bogus");
		expect(status).toBe(1);
		expect(stderr).toContain("参数有误：");
		expect(stderr).toContain("用法：tga cli");
	}, 30_000);

	it("config.json 有问题：只打印说明和正确写法，没有调用栈，退出码 1", async () => {
		await put(".tgagent/cli/config.json", JSON.stringify({ server: "ws://", token: TOKEN, currentConversation: 1 }));
		const { status, stderr } = runCli();
		expect(status).toBe(1);
		expect(stderr).toContain("config.json 有问题：");
		expect(stderr).toContain("/server：不是合法的地址");
		expect(stderr).toContain("正确的写法：");
		expect(stderr).not.toMatch(/\n\s+at /);
		expect(stderr).not.toContain(TOKEN);
	}, 30_000);

	it("本机后端还没有令牌：提示先启动一次 tga serve，退出码 1", () => {
		const { status, stderr } = runCli();
		expect(status).toBe(1);
		expect(stderr).toContain("先在这台电脑上启动一次 tga serve");
	}, 30_000);

	it("不在终端里运行时拒绝打开界面；令牌已经复制进配置", async () => {
		await put(".tgagent/server/token", `${TOKEN}\n`);
		const { status, stderr } = runCli();
		expect(status).toBe(1);
		expect(stderr).toBe("tga cli 需要在终端里运行。\n");
		const config = JSON.parse(await readFile(join(home, ".tgagent", "cli", "config.json"), "utf8"));
		expect(config).toEqual({ server: "ws://127.0.0.1:7420", currentConversation: 1, token: TOKEN });
	}, 30_000);
});
