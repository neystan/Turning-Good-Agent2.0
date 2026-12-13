import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireLock } from "../src/server/data-dir.ts";
import { sandboxProblem } from "../src/server/serve-command.ts";
import { connect } from "./fixtures/test-client.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const EMIT_SIGINT = pathToFileURL(fileURLToPath(new URL("./fixtures/emit-sigint.ts", import.meta.url))).href;
const TRACE_IMPORTS = pathToFileURL(fileURLToPath(new URL("./fixtures/trace-imports.ts", import.meta.url))).href;
// 虚构的密钥。
const KEY = "sk-test-key-in-file";

let dataDir: string;
const children: ChildProcessWithoutNullStreams[] = [];

beforeEach(async () => {
	dataDir = await mkdtemp(join(tmpdir(), "tga-serve-command-"));
});

afterEach(async () => {
	for (const child of children.splice(0)) {
		if (child.exitCode === null && child.signalCode === null) {
			const exited = new Promise((resolve) => child.once("exit", resolve));
			child.kill("SIGKILL");
			await exited;
		}
	}
	await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
});

/** 在 dataDir 里写一个合法的 models.json（虚构密钥）。 */
function writeValidModels(dir = dataDir): Promise<void> {
	return writeFile(join(dir, "models.json"), JSON.stringify({ providers: { deepseek: { apiKey: KEY } } }));
}

type Serve = {
	readonly child: ChildProcessWithoutNullStreams;
	readonly output: { stdout: string; stderr: string };
	/** 进程退出时得到退出码。 */
	readonly exit: Promise<number | null>;
	/** 等到标准输出里出现 pattern，返回匹配结果；进程先退出时报错。 */
	waitForStdout(pattern: RegExp): Promise<RegExpMatchArray>;
	/** 模拟按一次 Ctrl+C。 */
	pressCtrlC(times?: number): void;
};

/** 在子进程里运行 tga serve，数据目录和端口由参数给出。 */
function runServe(args: string[]): Serve {
	const child = spawn(process.execPath, [
		"--disable-warning=ExperimentalWarning",
		"--import",
		EMIT_SIGINT,
		MAIN,
		"serve",
		...args,
	]);
	children.push(child);
	const output = { stdout: "", stderr: "" };
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		output.stdout += chunk;
	});
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		output.stderr += chunk;
	});
	const exit = new Promise<number | null>((resolve) => child.once("close", (code) => resolve(code)));
	return {
		child,
		output,
		exit,
		waitForStdout(pattern) {
			return new Promise((resolve, reject) => {
				const check = () => {
					const match = pattern.exec(output.stdout);
					if (match === null) return;
					child.stdout.off("data", check);
					resolve(match);
				};
				child.stdout.on("data", check);
				void exit.then(() =>
					reject(new Error(`进程已退出，输出里没有 ${pattern}：${output.stdout}${output.stderr}`)),
				);
				check();
			});
		},
		pressCtrlC(times = 1) {
			child.stdin.write("SIGINT\n".repeat(times));
		},
	};
}

describe("tga serve", () => {
	it("启动后打印数据目录、地址和根对话的模型，客户端能连上；按 Ctrl+C 正常关闭，退出码 0", async () => {
		await writeValidModels();
		const serve = runServe(["--data", dataDir, "--port", "0"]);
		const [, port] = await serve.waitForStdout(/地址：ws:\/\/127\.0\.0\.1:(\d+)\n {2}根对话的模型：.*\n/);
		expect(serve.output.stdout).toContain("已启动");
		expect(serve.output.stdout).toContain(`数据目录：${dataDir}`);
		expect(serve.output.stdout).toContain("根对话的模型：deepseek/deepseek-flash");

		const token = (await readFile(join(dataDir, "token"), "utf8")).trim();
		const client = await connect(Number(port), token);
		expect(await client.request({ type: "watch", conversationId: 1 })).toMatchObject({ ok: true });
		await serve.waitForStdout(/连接 #1 已建立/);

		serve.pressCtrlC();
		expect(await client.closed).toBe(1001);
		expect(client.messages.at(-1)).toEqual({ type: "watch.end", conversationId: 1, reason: "ended" });
		expect(await serve.exit).toBe(0);
		expect(serve.output.stdout).toContain("已关闭");
		expect(serve.output.stdout).not.toContain(token);
		expect(serve.output.stderr).toBe("");
		acquireLock(dataDir)();
	}, 30_000);

	it("存储出错（tga.db 被别的连接锁住）：日志写出后台报告和说明，关闭后退出，退出码 1", async () => {
		// 自定义厂商指向本机一个没人监听的端口：万一消息存进去、开始回答，也不会访问外网。
		await writeFile(
			join(dataDir, "models.json"),
			JSON.stringify({
				providers: { local: { baseUrl: "http://127.0.0.1:9/v1", apiKey: KEY, models: [{ id: "model-a" }] } },
			}),
		);
		const serve = runServe(["--data", dataDir, "--port", "0"]);
		const [, port] = await serve.waitForStdout(/地址：ws:\/\/127\.0\.0\.1:(\d+)\n {2}根对话的模型：.*\n/);
		// 另开一个连接拿住写锁：后端提交消息时等 5 秒拿不到锁，存储报错。
		const blocker = new DatabaseSync(join(dataDir, "tga.db"), { timeout: 5000 });
		blocker.exec("BEGIN IMMEDIATE");
		try {
			const token = (await readFile(join(dataDir, "token"), "utf8")).trim();
			const client = await connect(Number(port), token);
			client.sendRaw(JSON.stringify({ type: "submit", id: "1", conversationId: 1, requestId: "r-1", text: "你好" }));
			await serve.waitForStdout(/后台报告 storage_failed/);
		} finally {
			// 报错之后就放开：关闭存储时还要写数据库，一直锁着会再等 5 秒。
			blocker.exec("ROLLBACK");
			blocker.close();
		}
		expect(await serve.exit).toBe(1);
		expect(serve.output.stdout).toContain("存储出错，后端无法继续运行，正在退出");
		expect(serve.output.stderr).toBe("");
		// 退出前已释放单实例锁。
		acquireLock(dataDir)();
	}, 30_000);

	it("关闭过程中再按一次 Ctrl+C：立即退出，退出码 1", async () => {
		await writeValidModels();
		const serve = runServe(["--data", dataDir, "--port", "0"]);
		await serve.waitForStdout(/根对话的模型：/);
		serve.pressCtrlC(2);
		expect(await serve.exit).toBe(1);
		expect(serve.output.stdout).not.toContain("已关闭");
	}, 30_000);

	it("models.json 有问题时拒绝启动：只打印说明和正确写法，没有调用栈和密钥", async () => {
		const path = join(dataDir, "models.json");
		await writeFile(
			path,
			JSON.stringify({ providers: { deepseek: { apiKey: KEY, baseUrl: "https://example.com" } } }),
		);
		const serve = runServe(["--data", dataDir, "--port", "0"]);
		expect(await serve.exit).toBe(1);
		const { stdout, stderr } = serve.output;
		expect(stdout).toBe("");
		expect(stderr).toContain(`models.json 有问题：${path}`);
		expect(stderr).toContain("/providers/deepseek/baseUrl：内置厂商只能写 apiKey");
		expect(stderr).toContain("正确的写法：");
		expect(stderr).not.toContain(KEY);
		expect(stderr).not.toMatch(/\n\s+at /);
	}, 30_000);

	it("同一个数据目录起第二个 tga serve：退出码 1，提示数据目录被占用", async () => {
		await writeValidModels();
		const first = runServe(["--data", dataDir, "--port", "0"]);
		await first.waitForStdout(/根对话的模型：/);
		const second = runServe(["--data", dataDir, "--port", "0"]);
		expect(await second.exit).toBe(1);
		expect(second.output.stderr).toBe(`另一个后端正在使用这个数据目录：${dataDir}\n`);
	}, 30_000);

	it("端口被占用：退出码 1，提示端口被占用", async () => {
		const blocker = createServer();
		await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
		try {
			const { port } = blocker.address() as { port: number };
			await writeValidModels();
			const serve = runServe(["--data", dataDir, "--port", String(port)]);
			expect(await serve.exit).toBe(1);
			expect(serve.output.stderr).toBe(`端口 ${port} 已被占用\n`);
			// 失败后锁已释放。
			acquireLock(dataDir)();
		} finally {
			await new Promise((resolve) => blocker.close(resolve));
		}
	}, 30_000);

	it("参数不对时退出码 1；--help 显示用法", async () => {
		for (const args of [["--port", "abc"], ["--port", "70000"], ["--bogus"], ["extra"]]) {
			const serve = runServe(["--data", dataDir, ...args]);
			expect(await serve.exit).toBe(1);
			expect(serve.output.stderr).toContain("用法：tga serve");
		}
		const help = runServe(["--data", dataDir, "--help"]);
		expect(await help.exit).toBe(0);
		expect(help.output.stdout).toContain("用法：tga serve");
		expect(help.output.stdout).toContain("--data <目录>");
		expect(help.output.stdout).toContain("--sandbox <容器名>");
		expect(help.output.stdout).toContain("stdio MCP 服务");
	}, 30_000);

	it("启动信息写明工具在哪里执行：不带 --sandbox 是本机、不隔离", async () => {
		await writeValidModels();
		const serve = runServe(["--data", dataDir, "--port", "0"]);
		await serve.waitForStdout(/根对话的模型：.*\n {2}执行环境：本机，不隔离\n/);
	}, 30_000);

	it.runIf(process.platform === "linux")(
		"--sandbox：启动时不检查容器在不在，启动信息写明容器名",
		async () => {
			await writeValidModels();
			const serve = runServe(["--data", dataDir, "--port", "0", "--sandbox", "tga-test-no-such-container"]);
			await serve.waitForStdout(/根对话的模型：.*\n {2}执行环境：容器 tga-test-no-such-container\n/);
			serve.pressCtrlC();
			expect(await serve.exit).toBe(0);
		},
		30_000,
	);

	it.runIf(process.platform !== "linux")(
		"--sandbox 在 Linux 以外的系统上：退出码 1，说明只支持 Linux",
		async () => {
			await writeValidModels();
			const serve = runServe(["--data", dataDir, "--port", "0", "--sandbox", "tga-sandbox"]);
			expect(await serve.exit).toBe(1);
			expect(serve.output.stdout).toBe("");
			expect(serve.output.stderr).toContain("--sandbox 只支持 Linux\n");
			expect(serve.output.stderr).toContain("用法：tga serve");
		},
		30_000,
	);

	it.runIf(process.platform === "linux")(
		"--sandbox 的容器名不合规：退出码 1，打印原因和用法",
		async () => {
			for (const name of ["-rm", "a b", "名字", ""]) {
				const serve = runServe(["--data", dataDir, "--port", "0", `--sandbox=${name}`]);
				expect(await serve.exit).toBe(1);
				expect(serve.output.stderr).toContain("容器名只能由字母、数字、下划线、点和减号组成，开头是字母或数字\n");
				expect(serve.output.stderr).toContain("用法：tga serve");
			}
		},
		30_000,
	);

	it("--sandbox 能不能用：只认 Linux；容器名只能有字母、数字、下划线、点和减号，开头是字母或数字", () => {
		for (const name of ["tga-sandbox", "a", "0box", "Tga_Sandbox.2"]) {
			expect(sandboxProblem(name, "linux")).toBeUndefined();
			expect(sandboxProblem(name, "win32")).toBe("--sandbox 只支持 Linux");
			expect(sandboxProblem(name, "darwin")).toBe("--sandbox 只支持 Linux");
		}
		for (const name of ["", "-rm", ".hidden", "_x", "a b", "a/b", "a;b", "名字", "a\n"]) {
			expect(sandboxProblem(name, "linux")).toMatch(/^容器名只能由/);
		}
	});

	it("--help 和参数不对时先解析参数，不加载后端：不加载 serve.ts，也不加载任何依赖包", () => {
		const node = ["--disable-warning=ExperimentalWarning", "--import", TRACE_IMPORTS];
		for (const args of [["--help"], ["--port", "abc"]]) {
			const command = [...node, MAIN, "serve", "--data", dataDir, ...args];
			const result = spawnSync(process.execPath, command, { encoding: "utf8" });
			expect(result.status).toBe(args[0] === "--help" ? 0 : 1);
			const loaded = result.stderr.split("\n").flatMap((line) => (line.startsWith("加载 ") ? [line.slice(3)] : []));
			// 对照：记录确实生效，解析参数的模块记下来了。
			expect(loaded.some((url) => url.endsWith("/src/server/serve-command.ts"))).toBe(true);
			expect(loaded.filter((url) => url.endsWith("/src/server/serve.ts") || url.includes("/node_modules/"))).toEqual(
				[],
			);
		}
	}, 30_000);
});
