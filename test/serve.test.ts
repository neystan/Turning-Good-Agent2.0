import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireLock } from "../src/server/data-dir.ts";
import { type Server, startServer } from "../src/server/serve.ts";
import { StartupError } from "../src/server/startup-error.ts";
import { fauxModels } from "./fixtures/faux-models.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/start-server.ts", import.meta.url));
// 虚构的密钥。
const KEY = "sk-test-key-in-file";

let dataDir: string;
/** 测试中启动的后端和子进程，结束时统一关掉，免得删不掉临时目录。 */
const servers: Server[] = [];
const children: ChildProcess[] = [];

beforeEach(async () => {
	dataDir = await mkdtemp(join(tmpdir(), "tga-serve-"));
});

afterEach(async () => {
	await Promise.all(servers.splice(0).map((server) => server.close()));
	await Promise.all(children.splice(0).map(killChild));
	await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
});

/** 启动一个后端，并登记到测试结束时关闭。 */
async function start(options: Parameters<typeof startServer>[0]): Promise<Server> {
	const server = await startServer(options);
	servers.push(server);
	return server;
}

/** 读取根对话当前用的模型。 */
async function rootModel(server: Server) {
	return (await server.root.agent(BACKGROUND_CONTEXT)).model;
}

describe("startServer", () => {
	it("第一次启动时用默认模型创建根对话；换了默认模型再启动，根对话的模型不变", async () => {
		const first = await start({ dataDir, port: 0, models: fauxModels({ defaultModel: "faux-1" }) });
		expect(first.root.id).toBe(ROOT_CONVERSATION_ID);
		expect(await rootModel(first)).toEqual({ provider: "faux", modelId: "faux-1" });
		await first.close();

		const second = await start({ dataDir, port: 0, models: fauxModels({ defaultModel: "faux-2" }) });
		expect(await rootModel(second)).toEqual({ provider: "faux", modelId: "faux-1" });
	});

	it("准备令牌，重启后沿用同一个", async () => {
		const first = await start({ dataDir, port: 0, models: fauxModels() });
		expect(first.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(await readFile(join(dataDir, "token"), "utf8")).toBe(first.token);
		await first.close();

		const second = await start({ dataDir, port: 0, models: fauxModels() });
		expect(second.token).toBe(first.token);
	});

	it("数据目录不存在时自动创建（包括上层目录）", async () => {
		const nested = join(dataDir, "a", "b", "server");
		const server = await start({ dataDir: nested, port: 0, models: fauxModels() });
		expect(await readFile(join(nested, "token"), "utf8")).toBe(server.token);
	});

	it("不传模型时读取数据目录下的 models.json", async () => {
		await writeFile(join(dataDir, "models.json"), JSON.stringify({ providers: { deepseek: { apiKey: KEY } } }));
		const server = await start({ dataDir, port: 0 });
		expect(await rootModel(server)).toEqual({ provider: "deepseek", modelId: "deepseek-flash" });
	});

	it("关闭后释放单实例锁，关闭可以重复调用", async () => {
		const server = await startServer({ dataDir, port: 0, models: fauxModels() });
		await server.close();
		await server.close();
		acquireLock(dataDir)();
	});
});

describe("startServer：models.json 有问题时拒绝启动（完成标准第 9 条）", () => {
	const cases: [string, string | undefined, string][] = [
		["文件不存在", undefined, "找不到这个文件"],
		["不是合法的 JSON", `{ "providers": { "deepseek": { "apiKey": "${KEY}", } } }`, "不是合法的 JSON"],
		[
			"字段不对",
			JSON.stringify({ providers: { deepseek: { apiKey: KEY, baseUrl: "https://example.com" } } }),
			"/providers/deepseek/baseUrl：内置厂商只能写 apiKey",
		],
	];

	it.each(cases)("%s：给出文件路径、问题和正确写法，不带密钥，并释放锁", async (_name, content, problem) => {
		const path = join(dataDir, "models.json");
		if (content !== undefined) await writeFile(path, content);
		const error = await startServer({ dataDir, port: 0 }).then(
			(server) => {
				servers.push(server);
				return undefined;
			},
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(StartupError);
		const { message } = error as StartupError;
		expect(message).toContain(path);
		expect(message).toContain(problem);
		expect(message).toContain("正确的写法：");
		expect(message).not.toContain(KEY);
		acquireLock(dataDir)();
	});
});

describe("单实例（完成标准第 1 条）", () => {
	// 子进程带 --expose-gc 启动，夹具在报告就绪前做垃圾回收，顺带确认锁不会因为没人引用而丢失。
	it("同一个数据目录起第二个后端会失败；第一个被强行结束后，能立刻重新启动", async () => {
		const a = await spawnServer(dataDir);
		expect(a.ready).toBe(true);

		const b = await spawnServer(dataDir);
		expect(b.ready).toBe(false);
		expect(b.exitCode).toBe(1);
		expect(b.stderr).toContain(`另一个后端正在使用这个数据目录：${dataDir}`);

		await killChild(a.child);
		const c = await spawnServer(dataDir);
		expect(c.ready).toBe(true);
	}, 60_000);
});

type Spawned = { child: ChildProcess; ready: boolean; exitCode: number | null; stderr: string };

/** 在子进程里启动后端，等到它打印 ready，或者退出。 */
function spawnServer(dir: string): Promise<Spawned> {
	const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--expose-gc", FIXTURE, dir]);
	children.push(child);
	let stdout = "";
	let stderr = "";
	return new Promise((resolve, reject) => {
		child.on("error", reject);
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			stdout += chunk;
			if (stdout.includes("ready\n")) resolve({ child, ready: true, exitCode: null, stderr });
		});
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.on("close", (exitCode) => resolve({ child, ready: false, exitCode, stderr }));
	});
}

/** 强行结束子进程（Windows 上是 TerminateProcess），等它真正退出。 */
function killChild(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
	return new Promise((resolve) => {
		child.once("exit", () => resolve());
		child.kill("SIGKILL");
	});
}
