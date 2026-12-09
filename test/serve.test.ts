import type { ChildProcess } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { type ConversationId, type Report, ROOT_CONVERSATION_ID, type TaskId } from "@earendil-works/pi-durable";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { acquireLock } from "../src/server/data-dir.ts";
import { reportLine, type Server, startServer } from "../src/server/serve.ts";
import { StartupError } from "../src/server/startup-error.ts";
import { type ChildServer, killChild, spawnServer } from "./fixtures/child-server.ts";
import { fauxModels } from "./fixtures/faux-models.ts";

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

/** 在子进程里启动后端，并登记到测试结束时强行结束。 */
async function spawnChild(dir: string): Promise<ChildServer> {
	const spawned = await spawnServer(dir);
	children.push(spawned.child);
	return spawned;
}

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

	it.skipIf(process.platform === "win32")(
		"新建的数据目录只有自己能进（0700），上层目录也是新建的话同样（Windows 上不起作用）",
		async () => {
			const nested = join(dataDir, "home", "server");
			await start({ dataDir: nested, port: 0, models: fauxModels() });
			expect((await stat(nested)).mode & 0o777).toBe(0o700);
			expect((await stat(join(dataDir, "home"))).mode & 0o777).toBe(0o700);
		},
	);

	it("启动时删掉上次没写完的 models.json 和 TGA.md 的临时文件，别的文件不动", async () => {
		const leftovers = [
			"models.json.0f8fad5b-d9cb-469f-a165-70867728950e.tmp",
			"TGA.md.7c9e6679-7425-40de-944b-e07fc1f90ae7.tmp",
		];
		for (const name of [...leftovers, "notes.tmp"]) await writeFile(join(dataDir, name), "残留");
		await start({ dataDir, port: 0, models: fauxModels() });
		const names = await readdir(dataDir);
		expect(names.filter((name) => leftovers.includes(name))).toEqual([]);
		expect(names).toContain("notes.tmp");
	});

	it("不传模型时读取数据目录下的 models.json", async () => {
		await writeFile(join(dataDir, "models.json"), JSON.stringify({ providers: { deepseek: { apiKey: KEY } } }));
		const server = await start({ dataDir, port: 0 });
		expect(await rootModel(server)).toEqual({ provider: "deepseek", modelId: "deepseek-flash" });
	});

	it("端口被占用导致启动失败时，不接着做上次没做完的工作；换个端口启动以后才接着答完", async () => {
		// 第一次启动：模型慢慢回答，回答进行中正常关闭，留下一个没答完的回答。
		const first = fauxModels({ tokensPerSecond: 20 });
		first.faux.setResponses([fauxAssistantMessage("这个回答很长，会被关闭打断。".repeat(20))]);
		const server = await startServer({ dataDir, port: 0, models: first });
		await server.root.submit({ type: "input", content: "请慢慢回答" }, BACKGROUND_CONTEXT);
		await vi.waitFor(() => expect(first.faux.state.callCount).toBe(1));
		// 盯住 pi-durable 的 Harness 实现类的 resume()：两种顺序只差几毫秒，看模型有没有被请求测不稳定。
		const resume = vi.spyOn(Object.getPrototypeOf(server.harness), "resume");
		onTestFinished(() => resume.mockRestore());
		await server.close();

		// 端口被占着：启动失败，没调 resume()，模型也没被请求。
		const blocker = createServer();
		await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
		onTestFinished(() => new Promise<void>((resolve) => blocker.close(() => resolve())));
		const { port } = blocker.address() as AddressInfo;
		const second = fauxModels();
		second.faux.setResponses([fauxAssistantMessage("不该出现的回答")]);
		await expect(startServer({ dataDir, port, models: second })).rejects.toThrow(`端口 ${port} 已被占用`);
		expect(resume).not.toHaveBeenCalled();
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(second.faux.state.callCount).toBe(0);

		// 换一个端口：开始监听以后接着做，没答完的回答重新请求、答完。
		const third = fauxModels();
		third.faux.setResponses([fauxAssistantMessage("接着答完了")]);
		const restarted = await start({ dataDir, port: 0, models: third });
		expect(resume).toHaveBeenCalledTimes(1);
		await vi.waitFor(() => expect(third.faux.state.callCount).toBe(1));
		await restarted.root.waitForIdle(BACKGROUND_CONTEXT);
		const page = await restarted.root.entries({ order: "descending" }, 1, undefined, BACKGROUND_CONTEXT);
		expect(page.items[0]?.model?.[0]).toMatchObject({
			role: "assistant",
			content: [{ type: "text", text: "接着答完了" }],
		});
	}, 30_000);

	it("关闭后释放单实例锁，关闭可以重复调用", async () => {
		const server = await startServer({ dataDir, port: 0, models: fauxModels() });
		await server.close();
		await server.close();
		acquireLock(dataDir)();
	});
});

describe("startServer：models.json 有问题时拒绝启动", () => {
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

describe("单实例", () => {
	// 夹具在报告就绪前做垃圾回收，顺带确认锁不会因为没人引用而丢失。
	it("同一个数据目录起第二个后端会失败；第一个被强行结束后，能立刻重新启动", async () => {
		const a = await spawnChild(dataDir);
		expect(a.port).toBeDefined();

		const b = await spawnChild(dataDir);
		expect(b.port).toBeUndefined();
		expect(b.exitCode).toBe(1);
		expect(b.stderr).toContain(`另一个后端正在使用这个数据目录：${dataDir}`);

		await killChild(a.child);
		const c = await spawnChild(dataDir);
		expect(c.port).toBeDefined();
	}, 60_000);
});

describe("后台报告的日志", () => {
	it("写出报告里有的全部字段：任务、没有任务时的对话、扩展、原因、重启次数、宿主回调；没有的不写", () => {
		const task = { id: 52 as TaskId, kind: "generation", conversationId: 41 as ConversationId };
		const error = "出错了";
		const cases: [Report, string][] = [
			[
				{ kind: "task_interrupted", task, reason: "restart_limit", restarts: 5, error },
				"后台报告 task_interrupted（任务 52：generation，对话 41；原因 restart_limit，重启 5 次）：'出错了'",
			],
			[
				{ kind: "task_faulted", task, extension: "tga", reason: "threw", error },
				"后台报告 task_faulted（任务 52：generation，对话 41；扩展 tga，原因 threw）：'出错了'",
			],
			[
				{ kind: "task_outdated", task, reason: "missing_task", error },
				"后台报告 task_outdated（任务 52：generation，对话 41；原因 missing_task）：'出错了'",
			],
			[
				{ kind: "migration_failed", task, error },
				"后台报告 migration_failed（任务 52：generation，对话 41）：'出错了'",
			],
			[
				{ kind: "extension_error", extension: "tga", conversationId: 41 as ConversationId, error },
				"后台报告 extension_error（对话 41；扩展 tga）：'出错了'",
			],
			[
				{ kind: "extension_error", task, error },
				"后台报告 extension_error（任务 52：generation，对话 41）：'出错了'",
			],
			[{ kind: "host_error", callback: "models", error }, "后台报告 host_error（回调 models）：'出错了'"],
			[
				{ kind: "host_error", callback: "setTimer", task, error },
				"后台报告 host_error（任务 52：generation，对话 41；回调 setTimer）：'出错了'",
			],
			[{ kind: "storage_failed", error }, "后台报告 storage_failed：'出错了'"],
		];
		for (const [report, line] of cases) expect(reportLine(report)).toBe(line);
	});
});
