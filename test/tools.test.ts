import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ConversationId, ToolRegistration } from "@earendil-works/pi-durable";
import type { ShellExecOptions } from "@earendil-works/pi-durable/env";
import { createBashTool } from "@earendil-works/pi-durable/tools";
import { describe, expect, it, onTestFinished } from "vitest";
import type { Result } from "../src/protocol/messages.ts";
import { openExecution, UNAVAILABLE } from "../src/server/execution-env.ts";
import { tgaExtension } from "../src/server/extension.ts";
import { ExaConnection } from "../src/server/web/web-search.ts";
import { createWorker, type TestClient } from "./fixtures/test-client.ts";
import { startTestServer } from "./fixtures/test-server.ts";
import { answers, isIdle, live, toolResults } from "./fixtures/view.ts";

/** 回应成功时的 value；失败时抛出，带上错误码和原因。 */
function okValue<T>(result: Result): T {
	if (!result.ok) throw new Error(`请求失败：${result.error.code} ${result.error.message}`);
	return result.value as T;
}

/** 假模型的一次回答：按给出的顺序调用这些工具。 */
function callTools(...calls: [name: string, args: Parameters<typeof fauxToolCall>[1]][]) {
	return fauxAssistantMessage(
		calls.map(([name, args]) => fauxToolCall(name, args)),
		{ stopReason: "toolUse" },
	);
}

/** 开始看一个对话。 */
async function watch(client: TestClient, conversationId: number): Promise<void> {
	okValue(await client.request({ type: "watch", conversationId }));
}

let nextRequest = 0;

/** 在一个已经在看的对话里发一条消息。 */
async function submit(client: TestClient, conversationId: number, text: string): Promise<void> {
	nextRequest++;
	okValue(await client.request({ type: "submit", conversationId, requestId: `r-${nextRequest}`, text }));
}

/** 等到对话空闲，并且最后一条回答是 text。 */
function waitForFinal(client: TestClient, conversationId: number, text: string): Promise<true> {
	return client.waitFor(() => {
		const view = client.views.get(conversationId);
		return isIdle(view) && answers(view).at(-1)?.text === text ? true : undefined;
	});
}

describe("工作文件夹", () => {
	it("第一次写文件或执行命令时才有文件夹；读、写、编辑和 bash 都在对话自己的工作文件夹里", async () => {
		const { faux, connect, dataDir } = await startTestServer();
		const client = await connect();
		const worker = await createWorker(client);
		const other = okValue<{ conversationId: number }>(
			await client.request({ type: "create", modelFrom: 1 }),
		).conversationId;
		await watch(client, worker);
		await watch(client, other);
		const first = join(dataDir, "workspace", String(worker));
		const second = join(dataDir, "workspace", String(other));
		expect(existsSync(first)).toBe(false);
		expect(existsSync(second)).toBe(false);

		faux.setResponses([
			fauxAssistantMessage("你好"),
			callTools(["write", { path: "notes/hello.txt", content: "你好" }]),
			callTools(["edit", { path: "notes/hello.txt", edits: [{ oldText: "你好", newText: "你好，世界" }] }]),
			callTools(["read", { path: "notes/hello.txt" }]),
			callTools(["bash", { command: "cat notes/hello.txt" }]),
			fauxAssistantMessage("第一个对话做完了"),
			callTools(["write", { path: "hello.txt", content: "第二个对话" }]),
			fauxAssistantMessage("第二个对话做完了"),
		]);
		// 不调用工具的请求不建文件夹：建执行环境时不做任何读写（B-2 起），写文件、执行命令时才建。
		await submit(client, worker, "你好");
		await waitForFinal(client, worker, "你好");
		expect(existsSync(first)).toBe(false);
		expect(existsSync(second)).toBe(false);

		await submit(client, worker, "在工作文件夹里读写文件");
		await waitForFinal(client, worker, "第一个对话做完了");
		expect(await readFile(join(first, "notes", "hello.txt"), "utf8")).toBe("你好，世界");
		const results = toolResults(client.views.get(worker));
		expect(results.map((result) => [result.name, result.isError])).toEqual([
			["write", false],
			["edit", false],
			["read", false],
			["bash", false],
		]);
		// 读和 bash 用同一个相对路径找到了这个文件：bash 的当前目录就是工作文件夹。
		expect(results[2]!.text).toContain("你好，世界");
		expect(results[3]!.text).toContain("你好，世界");

		await submit(client, other, "在第二个对话里写文件");
		await waitForFinal(client, other, "第二个对话做完了");
		expect(await readFile(join(second, "hello.txt"), "utf8")).toBe("第二个对话");
		expect(existsSync(join(first, "hello.txt"))).toBe(false);
	}, 30_000);
});

describe("普通的出错", () => {
	it('读不存在的文件：出错说明是找不到文件，不会写成"执行环境不可用"', async () => {
		const { faux, connect } = await startTestServer();
		const client = await connect();
		const worker = await createWorker(client);
		await watch(client, worker);
		faux.setResponses([callTools(["read", { path: "no-such-file.txt" }]), fauxAssistantMessage("读过了")]);
		await submit(client, worker, "读一个不存在的文件");
		await waitForFinal(client, worker, "读过了");

		const [result] = toolResults(client.views.get(worker));
		expect(result).toMatchObject({ name: "read", isError: true });
		// 守护进程连得上，只是文件不存在：这不是执行环境的问题，说明不能被改写。
		expect(result!.text).toContain("ENOENT");
		expect(result!.text).not.toContain(UNAVAILABLE);
	}, 30_000);
});

describe("环境变量", () => {
	it("bash 里看不到名字带 KEY、TOKEN、SECRET、PASSWORD 的变量（不分大小写），其他变量照常可用", async () => {
		// 虚构的变量，只在这个测试里设。后端和测试在同一个进程里，后端的环境变量里也有它们。
		const fake = {
			TGA_TEST_API_KEY: "fake",
			Tga_Test_Token: "fake",
			TGA_TEST_SECRET_X: "fake",
			tga_test_password: "fake",
			TGA_TEST_PLAIN: "visible",
		};
		Object.assign(process.env, fake);
		onTestFinished(() => {
			for (const name of Object.keys(fake)) delete process.env[name];
		});
		const { faux, connect } = await startTestServer();
		// 用 bash 内置的 export -p 列出变量，不用 env：PATH 里可能有同名的脚本挡住它（比如 uv 放在 ~/.local/bin 里的 env）。
		faux.setResponses([callTools(["bash", { command: "export -p" }]), fauxAssistantMessage("看完了")]);
		const client = await connect();
		const worker = await createWorker(client);
		await watch(client, worker);
		await submit(client, worker, "列出环境变量");
		await waitForFinal(client, worker, "看完了");

		const [result] = toolResults(client.views.get(worker));
		expect(result!.isError).toBe(false);
		expect(result!.text).toMatch(/^declare -x TGA_TEST_PLAIN="visible"\r?$/m);
		expect(result!.text).toMatch(/^declare -x PATH=/m);
		expect(result!.text.toLowerCase()).not.toMatch(/tga_test_(api_key|token|secret_x|password)/);
		// 过滤的是交给命令的副本，后端自己的环境变量不变。
		expect(process.env.TGA_TEST_API_KEY).toBe("fake");
	}, 20_000);

	it("调用方自己传的变量照常加上；调用方不继承环境变量时，只有它传的那些", async () => {
		process.env.TGA_TEST_PLAIN = "visible";
		onTestFinished(() => {
			delete process.env.TGA_TEST_PLAIN;
		});
		// 直接用执行环境，不经过模型：pi 的 bash 默认不额外传变量，但别的调用方（比如 bash 的 prepare）可能会传。
		const dataDir = await mkdtemp(join(tmpdir(), "tga-env-"));
		const execution = openExecution({ dataDir, log: () => {} });
		onTestFinished(async () => {
			execution.close();
			await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
		});
		const env = execution.env({ conversationId: 1 as ConversationId });
		/** 在这个执行环境里用 export -p 列出变量。 */
		const exported = async (options: ShellExecOptions): Promise<string> => {
			let output = "";
			const onOutput = (text: string) => {
				output += text;
			};
			const result = await env.exec("export -p", { ...options, onOutput }, BACKGROUND_CONTEXT);
			expect(result.ok).toBe(true);
			return output;
		};

		// 名字像密钥也照常加上：这是调用方明确要传的。
		const added = await exported({ env: { TGA_TEST_OWN_TOKEN: "own" } });
		expect(added).toMatch(/^declare -x TGA_TEST_OWN_TOKEN="own"\r?$/m);
		expect(added).toMatch(/^declare -x TGA_TEST_PLAIN="visible"\r?$/m);
		const only = await exported({ env: { TGA_TEST_ONLY: "1" }, inheritEnv: false });
		expect(only).toMatch(/^declare -x TGA_TEST_ONLY="1"\r?$/m);
		expect(only).not.toContain("TGA_TEST_PLAIN");
	}, 20_000);
});

describe("执行顺序", () => {
	it("同一轮里有 bash 时按模型给出的顺序一个一个执行，后面的读也要等", async () => {
		const { faux, connect } = await startTestServer();
		// 同时执行的话，读会在 bash 写好文件之前执行，找不到文件。
		faux.setResponses([
			callTools(["bash", { command: "sleep 1 && echo hello > a.txt" }], ["read", { path: "a.txt" }]),
			fauxAssistantMessage("按顺序做完了"),
		]);
		const client = await connect();
		const worker = await createWorker(client);
		await watch(client, worker);
		// 记下这一轮调用的状态变化。
		const states = new Set<string>();
		const done = client.waitFor(() => {
			const view = client.views.get(worker);
			const tools = live(view).tools;
			if (tools !== undefined) states.add(tools.map((tool) => `${tool.name}:${tool.status}`).join(" "));
			return isIdle(view) && answers(view).at(-1)?.text === "按顺序做完了" ? true : undefined;
		});
		await submit(client, worker, "先运行命令再读文件");
		await done;

		expect(states).toContain("bash:running read:pending");
		const results = toolResults(client.views.get(worker));
		expect(results.map((result) => [result.name, result.isError])).toEqual([
			["bash", false],
			["read", false],
		]);
		expect(results[1]!.text).toContain("hello");
	}, 20_000);

	it("写、编辑、bash、edit_tga_md、note、schedule、subagent 标成按顺序执行，recall 同时执行，读和两个网页工具保持 pi 的默认（只有它们的一轮同时执行）；两个网页工具和 recall 声明可以重跑", async () => {
		const { server } = await startTestServer();
		// worker 用的工具（#1 是 Router，只有工具 worker）。
		const agent = await server.daily.agent(BACKGROUND_CONTEXT);
		// 新的工具排在最后：之前建的对话，pi-durable 只是加上新的，已有的工具不动。
		expect(agent.tools.map((tool) => tool.name)).toEqual([
			"read",
			"write",
			"edit",
			"bash",
			"web_search",
			"web_fetch",
			"edit_tga_md",
			"note",
			"recall",
			"schedule",
			"subagent",
		]);
		const modes = Object.fromEntries(agent.tools.map((tool) => [tool.name, tool.executionMode ?? "默认"]));
		expect(modes).toEqual({
			read: "默认",
			write: "sequential",
			edit: "sequential",
			bash: "sequential",
			web_search: "默认",
			web_fetch: "默认",
			edit_tga_md: "sequential",
			note: "sequential",
			recall: "parallel",
			schedule: "sequential",
			subagent: "sequential",
		});
		// 可以重跑的工具，后端在调用中途退出后，重启时由 pi-durable 重新执行；其他的用 pi 的默认，不重跑。
		const replays = Object.fromEntries(agent.tools.map((tool) => [tool.name, tool.replay ?? "默认"]));
		expect(replays).toEqual({
			read: "默认",
			write: "默认",
			edit: "默认",
			bash: "默认",
			web_search: "safe",
			web_fetch: "safe",
			edit_tga_md: "默认",
			note: "默认",
			recall: "safe",
			schedule: "默认",
			subagent: "默认",
		});
	});
});

describe("bash 的超时", () => {
	it("改装后的 bash：没给超时按 120 秒，超过 600 秒按 600 秒（Linux 上转后台，见 background-text.test.ts）；说明写明默认值和上限；只有 Linux 上有 run_in_background", async () => {
		// 改装工具用不到数据目录、Exa、日志、记忆、skill 的目录、取消定时任务的函数和整理任务的定义，随便给一个；
		// Exa 的连接不搜索就不联网。
		const wrap = tgaExtension(
			"data",
			{ exa: new ExaConnection(), log: () => {} },
			undefined as never,
			undefined as never,
			undefined as never,
			undefined as never,
			undefined as never,
		).wraps?.find((item) => "tool" in item && item.tool === "bash");
		if (wrap === undefined || !("tool" in wrap)) throw new Error("TGA 扩展没有改装 bash");
		// 用一个只记下超时的 bash 代替 pi 的 bash，看改装后交给它的值。
		const timeouts: unknown[] = [];
		const recorder: ToolRegistration = {
			...createBashTool(),
			execute: async (args) => {
				timeouts.push((args as { timeout?: number }).timeout);
				return { output: [] };
			},
		};
		const bash = wrap.wrap(recorder);
		// Linux 上超时超过 600 秒、没设 run_in_background 的按后台跑，要真的建任务，这里只在别的系统上试。
		const linux = process.platform === "linux";
		for (const timeout of linux ? [undefined, 30, 600] : [undefined, 30, 600, 900]) {
			await bash.execute({ command: "true", timeout }, { env: undefined } as never, BACKGROUND_CONTEXT);
		}
		expect(timeouts).toEqual(linux ? [120, 30, 600] : [120, 30, 600, 600]);
		expect(bash.description).toContain("time out after 120 seconds by default and 600 seconds at most");
		expect(bash.description).not.toContain("Optionally provide a timeout");
		expect(JSON.stringify(bash.parameters)).toContain("default 120, maximum 600");
		expect(JSON.stringify(bash.parameters).includes("run_in_background")).toBe(linux);
		expect(bash.description.includes("run_in_background")).toBe(linux);
	});

	it("命令超时后被结束，模型得到出错结果", async () => {
		const { faux, connect, dataDir } = await startTestServer();
		faux.setResponses([
			callTools(["bash", { command: "sleep 2 && echo late > late.txt", timeout: 1 }]),
			fauxAssistantMessage("超时了"),
		]);
		const client = await connect();
		const worker = await createWorker(client);
		await watch(client, worker);
		await submit(client, worker, "运行一个会超时的命令");
		await waitForFinal(client, worker, "超时了");

		const [result] = toolResults(client.views.get(worker));
		expect(result).toMatchObject({ name: "bash", isError: true });
		expect(result!.text).toContain("Command timed out after 1 seconds");
		// 命令要是还在运行，开始 2 秒后会写出 late.txt。
		await sleep(2_500);
		expect(existsSync(join(dataDir, "workspace", String(worker), "late.txt"))).toBe(false);
	}, 20_000);
});

describe("中止", () => {
	it("中止回答时，正在执行的 bash 命令被结束", async () => {
		const { faux, connect, dataDir } = await startTestServer();
		faux.setResponses([
			callTools(["bash", { command: "echo started && sleep 2 && echo late > late.txt" }]),
			fauxAssistantMessage("不会用到"),
		]);
		const client = await connect();
		const worker = await createWorker(client);
		await watch(client, worker);
		await submit(client, worker, "运行一个长命令");
		// 等命令真的开始运行（已经有输出），再中止。
		await client.waitFor(() =>
			live(client.views.get(worker)).tools?.[0]?.output?.includes("started") ? true : undefined,
		);
		okValue(await client.request({ type: "abort", conversationId: worker }));
		await client.waitFor(() => (isIdle(client.views.get(worker)) ? true : undefined));

		const [result] = toolResults(client.views.get(worker));
		expect(result).toMatchObject({ name: "bash", isError: true });
		// 命令要是还在运行，开始 2 秒后会写出 late.txt。
		await sleep(2_500);
		expect(existsSync(join(dataDir, "workspace", String(worker), "late.txt"))).toBe(false);
	}, 20_000);
});
