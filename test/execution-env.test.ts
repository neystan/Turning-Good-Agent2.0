import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Connection, type RemoteInfo } from "@earendil-works/pi-env";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { type Execution, logOutput, lostReason, openExecution, UNAVAILABLE } from "../src/server/execution-env.ts";
import { killChild, spawnServer } from "./fixtures/child-server.ts";
import { startFakeExa } from "./fixtures/fake-exa.ts";
import { startFakeSite, webOptions } from "./fixtures/fake-site.ts";
import { connect, createWorker } from "./fixtures/test-client.ts";
import { startTestServer } from "./fixtures/test-server.ts";
import { answers, isIdle, live, toolResults } from "./fixtures/view.ts";

/** 在临时数据目录上建一个执行环境，测试结束时断开连接、删除目录。 */
async function openTestExecution(): Promise<{ execution: Execution; dataDir: string; logs: string[] }> {
	const dataDir = await mkdtemp(join(tmpdir(), "tga-env-"));
	const logs: string[] = [];
	const execution = openExecution({ dataDir, log: (line) => logs.push(line) });
	onTestFinished(async () => {
		execution.close();
		await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
	});
	return { execution, dataDir, logs };
}

/** 对话编号。 */
function conversation(id: number): ConversationId {
	return id as ConversationId;
}

/** 这个进程还在不在。 */
function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** 等到这个进程不在了；最多等 5 秒。 */
async function waitGone(pid: number): Promise<void> {
	await expect.poll(() => alive(pid), { timeout: 5_000, interval: 50 }).toBe(false);
}

describe("出错说明里的原因", () => {
	it("启动命令有输出时，取最后一个 Error: 开头的行", () => {
		const message = [
			"pi-env exited with code 255 before it was ready",
			"remote stderr:",
			'time="2026-12-09T13:52:55-05:00" level=warning msg="无关的警告"',
			"Error: 前一个错误",
			"Error: can only create exec sessions on running containers: container state improper",
			"收尾的一行",
		].join("\n");
		expect(lostReason(message)).toBe(
			"Error: can only create exec sessions on running containers: container state improper",
		);
	});

	it("输出里没有 Error: 开头的行时取最后一行，空行不算", () => {
		const message = "pi-env exited with code 1 before it was ready\nremote stderr:\n第一行\n最后一行\n\n";
		expect(lostReason(message)).toBe("最后一行");
	});

	it("没有输出时取 pi-env 自己那句的第一行", () => {
		expect(lostReason("pi-env connection lost")).toBe("pi-env connection lost");
		expect(lostReason("spawn podman ENOENT\n第二行")).toBe("spawn podman ENOENT");
	});

	it("太长时截到 200 个字符", () => {
		const reason = lostReason(
			`pi-env exited with code 1 before it was ready\nremote stderr:\nError: ${"长".repeat(300)}`,
		);
		expect([...reason]).toHaveLength(201);
		expect(reason.endsWith("…")).toBe(true);
	});
});

describe("写进后端日志的诊断输出", () => {
	it('每行开头加上"执行环境："，去掉控制序列和控制字符，截到 200 个字符，空行不写', () => {
		const logs: string[] = [];
		const text = [
			"\u001b[31mError:\u001b[0m 容器没在运行\r",
			"",
			"   ",
			"第二行\u0007带着响铃\u0085和别的控制字符",
			"长".repeat(300),
		].join("\n");
		logOutput(text, (line) => logs.push(line));
		expect(logs).toEqual([
			"执行环境：Error: 容器没在运行",
			"执行环境：第二行 带着响铃 和别的控制字符",
			`执行环境：${"长".repeat(200)}…`,
		]);
	});
});

describe("本机的执行环境", () => {
	it("执行环境对象上带着系统、工作文件夹和数据目录；建它时不访问守护进程，也不建文件夹", async () => {
		const requests = [
			vi.spyOn(Connection.prototype, "info"),
			vi.spyOn(Connection.prototype, "session"),
			vi.spyOn(Connection.prototype, "request"),
		];
		onTestFinished(() => {
			for (const spy of requests) spy.mockRestore();
		});
		const { execution, dataDir } = await openTestExecution();
		const env = execution.env({ conversationId: conversation(7) });
		expect(env.place).toEqual({ kind: "local", platform: process.platform, dataDir });
		expect(env.cwd).toBe(join(dataDir, "workspace", "7"));
		// 每次都是新的对象，id 相同：写和编辑按 id 加路径排队。
		const again = execution.env({ conversationId: conversation(7) });
		expect(again).not.toBe(env);
		expect(again.id).toBe(env.id);
		for (const spy of requests) expect(spy).not.toHaveBeenCalled();
		expect(existsSync(join(dataDir, "workspace"))).toBe(false);
	});

	it("容器模式的执行环境对象：工作文件夹是容器里的路径，id 带着容器名；建它时不访问容器", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "tga-env-"));
		const execution = openExecution({ dataDir, sandbox: "tga-test-box", log: () => {} });
		onTestFinished(async () => {
			execution.close();
			await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
		});
		const env = execution.env({ conversationId: conversation(7) });
		expect(env.place).toEqual({ kind: "sandbox" });
		expect(env.cwd).toBe("/workspace/7");
		expect(env.id).toBe("tga-sandbox:tga-test-box");
		expect(env.main).toBeUndefined();
		// 子对话（规格 3.17）：工作文件夹在主对话的文件夹里，浏览器的会话名按自己的编号。
		const child = execution.env({ conversationId: conversation(5400), parent: conversation(7) });
		expect(child.cwd).toBe("/workspace/7/a5400");
		expect(child.main).toEqual({ conversationId: 7, workspace: "/workspace/7" });
		expect(child.browserSession).toBe("tga-5400");
		expect(existsSync(join(dataDir, "workspace"))).toBe(false);
	});

	it("本机模式的子对话（规格 3.17）：工作文件夹在主对话的文件夹里，带着主对话的工作文件夹，浏览器的会话名按自己的编号", async () => {
		const { execution, dataDir } = await openTestExecution();
		const child = execution.env({ conversationId: conversation(5400), parent: conversation(7) });
		expect(child.cwd).toBe(join(dataDir, "workspace", "7", "a5400"));
		expect(child.main).toEqual({ conversationId: 7, workspace: join(dataDir, "workspace", "7") });
		expect(child.browserSession).toBe("tga-5400");
		expect(execution.env({ conversationId: conversation(7) }).main).toBeUndefined();
	});

	it("执行命令前先建好工作文件夹", async () => {
		const { execution, dataDir } = await openTestExecution();
		const env = execution.env({ conversationId: conversation(3) });
		const result = await env.exec("echo hello > made.txt", undefined, BACKGROUND_CONTEXT);
		expect(result).toMatchObject({ ok: true, value: { exitCode: 0 } });
		expect(existsSync(join(dataDir, "workspace", "3", "made.txt"))).toBe(true);
	}, 20_000);

	it("执行命令时带上这个对话的浏览器会话名 tga-<编号>，后端自己设了同名的变量也一样；调用方自己传了同名的变量时以调用方的为准", async () => {
		const { execution, dataDir } = await openTestExecution();
		// 后端进程自己也设了这个变量（比如开发者的终端里设过）：本机模式下它会进环境变量的副本，不能盖过对话的会话名。
		vi.stubEnv("AGENT_BROWSER_SESSION", "backend-own");
		onTestFinished(() => {
			vi.unstubAllEnvs();
		});
		/** 在这个对话的工作文件夹里把命令看到的 AGENT_BROWSER_SESSION 写进 session.txt，再读出来。 */
		const seen = async (id: number, env?: Record<string, string>): Promise<string> => {
			const result = await execution
				.env({ conversationId: conversation(id) })
				.exec('printf %s "$AGENT_BROWSER_SESSION" > session.txt', env && { env }, BACKGROUND_CONTEXT);
			expect(result).toMatchObject({ ok: true, value: { exitCode: 0 } });
			return readFile(join(dataDir, "workspace", String(id), "session.txt"), "utf8");
		};
		expect(execution.env({ conversationId: conversation(3) }).browserSession).toBe("tga-3");
		expect(await seen(3)).toBe("tga-3");
		expect(await seen(41)).toBe("tga-41");
		expect(await seen(3, { AGENT_BROWSER_SESSION: "caller-own" })).toBe("caller-own");
	}, 20_000);

	it("守护进程被结束后，之后的调用自动重新启动它", async () => {
		const { execution } = await openTestExecution();
		const env = execution.env({ conversationId: conversation(1) });
		expect((await env.exec("true", undefined, BACKGROUND_CONTEXT)).ok).toBe(true);
		const first = (await env.connection.info()).pid;
		process.kill(first);
		await waitGone(first);
		// 进程没了以后，连接要过一小会儿才知道；知道以前发出的操作会出错，之后的就重新启动守护进程。
		await expect
			.poll(async () => (await env.exec("true", undefined, BACKGROUND_CONTEXT)).ok, { timeout: 5_000, interval: 50 })
			.toBe(true);
		const second = (await env.connection.info()).pid;
		expect(second).not.toBe(first);
		expect(alive(second)).toBe(true);
	}, 20_000);

	it("断开以后守护进程退出，之后的操作出错", async () => {
		const { execution } = await openTestExecution();
		const env = execution.env({ conversationId: conversation(1) });
		expect((await env.exec("true", undefined, BACKGROUND_CONTEXT)).ok).toBe(true);
		const { pid } = await env.connection.info();
		execution.close();
		await waitGone(pid);
		const result = await env.exec("true", undefined, BACKGROUND_CONTEXT);
		expect(result.ok).toBe(false);
		// 可以重复调用。
		execution.close();
	}, 20_000);
});

describe("后端和执行环境", () => {
	it("后端关闭以后，守护进程不在了", async () => {
		const info = vi.spyOn(Connection.prototype, "info");
		onTestFinished(() => info.mockRestore());
		const { server, faux, connect } = await startTestServer();
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo ok" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("做完了"),
		]);
		const client = await connect();
		const worker = await createWorker(client);
		await client.request({ type: "watch", conversationId: worker });
		await client.request({ type: "submit", conversationId: worker, requestId: "r-1", text: "运行一条命令" });
		await client.waitFor(() => {
			const view = client.views.get(worker);
			return isIdle(view) && answers(view).at(-1)?.text === "做完了" ? true : undefined;
		});
		expect(toolResults(client.views.get(worker)).map((result) => result.isError)).toEqual([false]);

		const { pid } = (await info.mock.results[0]!.value) as RemoteInfo;
		expect(alive(pid)).toBe(true);
		await server.close();
		await waitGone(pid);
	}, 30_000);

	it("容器不可用时：四个工具出错并说明原因，web_fetch 说明全文没能保存，web_search 和 edit_tga_md 照常，回答照常结束", async () => {
		// 没有这个容器；没装 Podman 的系统上（比如 Windows）是 podman 启动不了。两种情况都算执行环境不可用。
		const site = await startFakeSite();
		const exa = await startFakeExa();
		const { faux, connect, dataDir } = await startTestServer({
			sandbox: "tga-test-no-such-container",
			web: { fetch: webOptions(site), exa: { url: exa.url } },
		});
		const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) => fauxToolCall(name, args);
		faux.setResponses([
			fauxAssistantMessage(
				[
					call("bash", { command: "echo ok > made.txt" }),
					call("read", { path: "a.txt" }),
					call("write", { path: "a.txt", content: "x" }),
					call("edit", { path: "a.txt", edits: [{ oldText: "x", newText: "y" }] }),
					call("web_fetch", { url: `${site.base}/long` }),
					call("web_search", { query: "TGA 测试" }),
					call("edit_tga_md", { edits: [{ oldText: "", newText: "## 用户\n\n测试用户\n" }] }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("做完了"),
		]);
		const client = await connect();
		const worker = await createWorker(client);
		await client.request({ type: "watch", conversationId: worker });
		await client.request({ type: "submit", conversationId: worker, requestId: "r-1", text: "把工具都用一遍" });
		await client.waitFor(() => {
			const view = client.views.get(worker);
			return isIdle(view) && answers(view).at(-1)?.text === "做完了" ? true : undefined;
		}, 20_000);

		const results = toolResults(client.views.get(worker));
		expect(results.map((result) => [result.name, result.isError])).toEqual([
			["bash", true],
			["read", true],
			["write", true],
			["edit", true],
			["web_fetch", false],
			["web_search", false],
			["edit_tga_md", false],
		]);
		for (const result of results.slice(0, 4)) expect(result.text).toContain(UNAVAILABLE);
		expect(results[4]!.text).toContain(`全文没能保存：${UNAVAILABLE}`);
		expect(await readFile(join(dataDir, "TGA.md"), "utf8")).toContain("测试用户");
		// 没有退回到在本机执行：数据目录里没有建出这个对话的工作文件夹（workspace/ 里只有启动时写进的内置 skill）。
		expect(existsSync(join(dataDir, "workspace", String(worker)))).toBe(false);
	}, 30_000);

	it("后端被强行结束后，正在执行的命令也被结束", async () => {
		const dataDir = await mkdtemp(join(tmpdir(), "tga-kill-"));
		const spawned = await spawnServer(dataDir, {
			bash: "echo started && sleep 2 && echo late > late.txt",
			answers: ["不会用到"],
		});
		onTestFinished(async () => {
			await killChild(spawned.child);
			await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
		});
		expect(spawned.port).toBeDefined();
		const client = await connect(spawned.port!, await readFile(join(dataDir, "token"), "utf8"));
		const worker = await createWorker(client);
		await client.request({ type: "watch", conversationId: worker });
		await client.request({ type: "submit", conversationId: worker, requestId: "r-1", text: "运行一个长命令" });
		// 等命令真的开始运行（已经有输出），再强行结束后端。
		await client.waitFor(() =>
			live(client.views.get(worker)).tools?.[0]?.output?.includes("started") ? true : undefined,
		);
		await killChild(spawned.child);
		// 命令要是还在运行，开始 2 秒后会写出 late.txt。
		await sleep(2_500);
		expect(existsSync(join(dataDir, "workspace", String(worker), "late.txt"))).toBe(false);
	}, 30_000);
});
