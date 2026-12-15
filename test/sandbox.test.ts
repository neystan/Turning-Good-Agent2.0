// 容器模式：读、写、编辑、bash 在 Podman 容器里执行。只在 Linux 上跑，要先构建好镜像 tga-sandbox；
// Linux 上没有 Podman 或没有镜像时，建容器失败，这些测试跟着失败，不跳过。
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import type { Result } from "../src/protocol/messages.ts";
import { UNAVAILABLE } from "../src/server/execution-env.ts";
import { sandboxEnvironmentText } from "../src/server/extension.ts";
import { startFakeExa } from "./fixtures/fake-exa.ts";
import { LONG_TEXT, startFakeSite, webOptions } from "./fixtures/fake-site.ts";
import { createSandbox, type Sandbox } from "./fixtures/sandbox.ts";
import { createWorker, type TestClient } from "./fixtures/test-client.ts";
import { startTestServer } from "./fixtures/test-server.ts";
import { answers, isIdle, toolResults } from "./fixtures/view.ts";

// 虚构的密钥。
const SECRET = "sk-test-secret-in-data-dir";

/** 系统时区。后端和测试在同一个进程里，读到的是同一个。 */
const systemZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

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

let nextRequest = 0;

/** 在一个对话里发一条消息，等到对话空闲、最后一条回答是 final。 */
async function ask(client: TestClient, conversationId: number, text: string, final: string): Promise<void> {
	nextRequest++;
	okValue(await client.request({ type: "submit", conversationId, requestId: `r-${nextRequest}`, text }));
	await client.waitFor(() => {
		const view = client.views.get(conversationId);
		return isIdle(view) && answers(view).at(-1)?.text === final ? true : undefined;
	}, 20_000);
}

/**
 * 等容器里的浏览器进程都退出（最多约 10 秒），再打印还剩几个。[r] 让 pgrep 匹配不到这条命令自己。
 * 浏览器都装在 /root/.agent-browser/browsers/ 下，Chrome 和它的崩溃报告进程都算。
 */
const COUNT_BROWSERS =
	"for i in $(seq 40); do pgrep -f 'agent-browse[r]/browsers' > /dev/null || break; sleep 0.25; done; " +
	"echo \"浏览器进程：$(pgrep -c -f 'agent-browse[r]/browsers')\"";

/** 在这次请求的消息里找 pattern 的第一个捕获组；找不到时抛错。用来让假模型接着用上一个工具结果里的路径。 */
function found(messages: readonly Message[], pattern: RegExp): string {
	const match = pattern.exec(JSON.stringify(messages))?.[1];
	if (match === undefined) throw new Error(`消息里没有 ${pattern}`);
	return match;
}

describe.skipIf(process.platform !== "linux")("容器模式", () => {
	let sandbox: Sandbox;

	beforeAll(async () => {
		sandbox = await createSandbox();
	}, 120_000);

	afterAll(async () => {
		await sandbox?.remove();
	}, 60_000);

	beforeEach(async () => {
		// 上一个用例可能把容器停了，也可能留下了文件。
		await sandbox.start();
		await sandbox.clear();
	}, 30_000);

	it("读、写、编辑、bash 都在容器里执行：当前目录是 /workspace/<编号>，文件落在挂进去的工作文件夹里", async () => {
		const { faux, connect, dataDir } = await startTestServer({ sandbox: sandbox.name });
		faux.setResponses([
			callTools(
				["write", { path: "notes/hello.txt", content: "你好" }],
				["edit", { path: "notes/hello.txt", edits: [{ oldText: "你好", newText: "你好，世界" }] }],
				["read", { path: "notes/hello.txt" }],
				["bash", { command: "pwd; id -u; cat notes/hello.txt; echo; cat /etc/os-release | head -1" }],
			),
			fauxAssistantMessage("做完了"),
		]);
		const client = await connect();
		const worker = await createWorker(client);
		okValue(await client.request({ type: "watch", conversationId: worker }));
		await ask(client, worker, "在容器里读写文件", "做完了");

		const results = toolResults(client.views.get(worker));
		expect(results.map((result) => [result.name, result.isError])).toEqual([
			["write", false],
			["edit", false],
			["read", false],
			["bash", false],
		]);
		expect(results[2]!.text).toContain("你好，世界");
		// 容器里是 root，系统是镜像里的 Ubuntu。
		expect(results[3]!.text.startsWith(`/workspace/${worker}\n0\n你好，世界\n`)).toBe(true);
		expect(results[3]!.text).toContain("Ubuntu");
		expect(await readFile(join(sandbox.workspace, String(worker), "notes", "hello.txt"), "utf8")).toBe("你好，世界");
		// 后端自己没有在数据目录里建这个对话的工作文件夹（workspace/ 里只有启动时写进的内置 skill）。
		expect(existsSync(join(dataDir, "workspace", String(worker)))).toBe(false);
	}, 60_000);

	it("容器里读不到后端的数据目录，看不到后端的进程和环境变量", async () => {
		// 虚构的变量，只在这个测试里设。后端和测试在同一个进程里，后端的环境变量里也有它。
		const marker = `visible-${randomBytes(4).toString("hex")}`;
		process.env.TGA_TEST_PLAIN = marker;
		onTestFinished(() => {
			delete process.env.TGA_TEST_PLAIN;
		});
		const { faux, connect, dataDir, server } = await startTestServer({ sandbox: sandbox.name });
		await writeFile(join(dataDir, "models.json"), JSON.stringify({ apiKey: SECRET }));
		faux.setResponses([
			callTools(
				["read", { path: join(dataDir, "models.json") }],
				["read", { path: join(dataDir, "tga.db") }],
				["bash", { command: `cat ${dataDir}/models.json ${dataDir}/token; ls -a ${dataDir}; ls /home; true` }],
				["bash", { command: "ps -eo args; cat /proc/[0-9]*/environ | tr '\\0' '\\n'; export -p" }],
			),
			fauxAssistantMessage("看完了"),
		]);
		const client = await connect();
		const worker = await createWorker(client);
		okValue(await client.request({ type: "watch", conversationId: worker }));
		await ask(client, worker, "试着读后端的文件", "看完了");

		const [models, database, files, processes] = toolResults(client.views.get(worker));
		expect(models).toMatchObject({ name: "read", isError: true });
		expect(database).toMatchObject({ name: "read", isError: true });
		expect(files!.text).toContain("No such file or directory");
		expect(processes!.isError).toBe(false);
		// 对照：容器里的进程列得出来，守护进程在里面。
		expect(processes!.text).toContain("/opt/pi-env/pi-env serve");
		const everything = [models, database, files, processes].map((result) => result!.text).join("\n");
		expect(everything).not.toContain(SECRET);
		expect(everything).not.toContain(server.token);
		expect(everything).not.toContain(marker);
		expect(everything).not.toContain("vitest");
	}, 60_000);

	it("系统提示是容器模式的文字，工作文件夹是容器里的路径", async () => {
		const { faux, connect } = await startTestServer({ sandbox: sandbox.name });
		let request: readonly Message[] = [];
		faux.setResponses([
			(context: { messages: readonly Message[] }) => {
				request = context.messages;
				return fauxAssistantMessage("你好");
			},
		]);
		const client = await connect();
		const worker = await createWorker(client);
		okValue(await client.request({ type: "watch", conversationId: worker }));
		await ask(client, worker, "你好", "你好");

		const system = request.find((message) => message.role === "system");
		const section = system?.role === "system" ? system.sections?.environment : undefined;
		const expected = sandboxEnvironmentText({ workspace: `/workspace/${worker}`, timeZone: systemZone });
		expect(section).toBe(`<environment>\n${expected}\n</environment>`);
	}, 60_000);

	it("skill：启动时写进的内置 skill 在容器里看得到；目录里写的是容器里的路径；模型在容器里读得到 SKILL.md，跑得了它带的脚本", async () => {
		// 服务器上，数据目录的 workspace/ 是容器工作文件夹的另一个入口（绑定挂载，部署说明 9.1）。测试里两个是分开的
		// 临时目录，启动前用链接模拟：后端写进、看到的数据目录的 workspace/skills，就是容器里的 /workspace/skills。
		const { faux, connect } = await startTestServer({
			sandbox: sandbox.name,
			prepare: (dataDir) => symlink(sandbox.workspace, join(dataDir, "workspace"), "dir"),
		});
		const folder = join(sandbox.workspace, "skills", "hello");
		await mkdir(join(folder, "scripts"), { recursive: true });
		await writeFile(
			join(folder, "SKILL.md"),
			"---\nname: hello\ndescription: 打招呼。\n---\n\n运行 scripts/hello.sh 加上名字。\n",
		);
		await writeFile(join(folder, "scripts", "hello.sh"), 'echo "你好，$1"\n');
		let request: readonly Message[] = [];
		faux.setResponses([
			(context: { messages: readonly Message[] }) => {
				request = context.messages;
				return callTools(
					["read", { path: "/workspace/skills/hello/SKILL.md" }],
					["bash", { command: "bash /workspace/skills/hello/scripts/hello.sh 小林" }],
					["read", { path: "/workspace/skills/tga-skill-creator/SKILL.md" }],
				);
			},
			fauxAssistantMessage("打过招呼了"),
		]);
		const client = await connect();
		const worker = await createWorker(client);
		okValue(await client.request({ type: "watch", conversationId: worker }));
		await ask(client, worker, "用 hello 打个招呼", "打过招呼了");

		const system = request.find((message) => message.role === "system");
		const skills = system?.role === "system" ? system.sections?.skills : undefined;
		expect(skills).toContain("skill 是针对某类任务的操作手册。/workspace/skills/ 下每个文件夹是一个 skill");
		expect(skills).toContain("- hello（/workspace/skills/hello/SKILL.md）\n  打招呼。");
		expect(skills).toContain("- tga-skill-installer（/workspace/skills/tga-skill-installer/SKILL.md）");
		const [read, bash, builtin] = toolResults(client.views.get(worker));
		expect(read).toMatchObject({ name: "read", isError: false });
		expect(read!.text).toContain("运行 scripts/hello.sh 加上名字。");
		expect(bash).toMatchObject({ name: "bash", isError: false });
		expect(bash!.text).toContain("你好，小林");
		expect(builtin).toMatchObject({ name: "read", isError: false });
		expect(builtin!.text).toContain("name: tga-skill-creator");
	}, 60_000);

	it("每个对话用自己的浏览器：两个对话各开一个网页，取标题各是各的；都关掉以后没有留下浏览器", async () => {
		const { faux, connect } = await startTestServer({ sandbox: sandbox.name });
		/** 标题是 title 的本地网页（data: 网址），不用联网。 */
		const page = (title: string) => `'data:text/html,<title>${title}</title>'`;
		faux.setResponses([
			callTools(["bash", { command: `agent-browser open ${page("alpha")}` }]),
			fauxAssistantMessage("甲开好了"),
			callTools(["bash", { command: `agent-browser open ${page("beta")}` }]),
			fauxAssistantMessage("乙开好了"),
			callTools(["bash", { command: "agent-browser get title && agent-browser close" }]),
			fauxAssistantMessage("甲看完了"),
			callTools(["bash", { command: `agent-browser get title && agent-browser close && ${COUNT_BROWSERS}` }]),
			fauxAssistantMessage("乙看完了"),
		]);
		const client = await connect();
		const worker = await createWorker(client);
		const second = okValue<{ conversationId: number }>(
			await client.request({ type: "create", modelFrom: 1 }),
		).conversationId;
		okValue(await client.request({ type: "watch", conversationId: worker }));
		okValue(await client.request({ type: "watch", conversationId: second }));
		await ask(client, worker, "打开甲", "甲开好了");
		await ask(client, second, "打开乙", "乙开好了");
		await ask(client, worker, "看甲的标题", "甲看完了");
		await ask(client, second, "看乙的标题", "乙看完了");

		const [openedA, titleA] = toolResults(client.views.get(worker));
		const [openedB, titleB] = toolResults(client.views.get(second));
		for (const result of [openedA, titleA, openedB, titleB]) {
			expect(result).toMatchObject({ name: "bash", isError: false });
		}
		// 第二个对话打开乙以后，第一个对话的浏览器里还是甲：两个对话不共用浏览器。
		expect(titleA!.text).toMatch(/^alpha\n/);
		expect(titleB!.text).toMatch(/^beta\n/);
		expect(titleB!.text).toContain("浏览器进程：0");
	}, 120_000);

	it("web_fetch 存的全文和 bash 超长输出的完整文件，都能用 read 接着读", async () => {
		const site = await startFakeSite();
		const { faux, connect } = await startTestServer({ sandbox: sandbox.name, web: { fetch: webOptions(site) } });
		faux.setResponses([
			callTools(["web_fetch", { url: `${site.base}/long` }]),
			(context: { messages: readonly Message[] }) => {
				const name = found(context.messages, /全文在工作文件夹的 web\/(\d+-site\.test\.md)/);
				return callTools(["read", { path: `web/${name}`, offset: 2003 }]);
			},
			callTools(["bash", { command: "seq 1 5000" }]),
			(context: { messages: readonly Message[] }) =>
				callTools(["read", { path: found(context.messages, /Full output: (\/tmp\/[^\s"<\\]+\.log)/), limit: 3 }]),
			fauxAssistantMessage("读完了"),
		]);
		const client = await connect();
		const worker = await createWorker(client);
		okValue(await client.request({ type: "watch", conversationId: worker }));
		await ask(client, worker, "读一个长网页，再运行一个输出很长的命令", "读完了");

		const [fetched, rest, , full] = toolResults(client.views.get(worker));
		expect(fetched).toMatchObject({ name: "web_fetch", isError: false });
		const name = /全文在工作文件夹的 web\/(\d+-site\.test\.md)/.exec(fetched!.text)?.[1];
		// 全文在挂进容器的工作文件夹里；文件第 1 行是来源、第 2 行空着，所以第 2003 行是正文的第 2001 行。
		const file = await readFile(join(sandbox.workspace, String(worker), "web", name!), "utf8");
		expect(file).toBe(`来源：${site.base}/long\n\n${LONG_TEXT}\n`);
		expect(rest).toMatchObject({ name: "read", isError: false });
		expect(rest!.text).toMatch(/^第 2001 行\n/);
		expect(rest!.text).toContain("第 2500 行");
		// 完整输出在容器的 /tmp 里，不在宿主上。
		expect(full).toMatchObject({ name: "read", isError: false });
		expect(full!.text).toMatch(/^1\n2\n3/);
	}, 60_000);

	it("容器停掉时工具出错、说明原因并记进日志，回答照常结束，web_search 照常；容器恢复后自动连上", async () => {
		const exa = await startFakeExa();
		const { faux, connect, logs } = await startTestServer({ sandbox: sandbox.name, web: { exa: { url: exa.url } } });
		faux.setResponses([
			callTools(["bash", { command: "echo first" }]),
			fauxAssistantMessage("连上了"),
			callTools(
				["bash", { command: "echo ok" }],
				["read", { path: "a.txt" }],
				["write", { path: "a.txt", content: "x" }],
				["web_search", { query: "TGA 测试" }],
			),
			fauxAssistantMessage("容器停着"),
			callTools(["bash", { command: "echo back" }]),
			fauxAssistantMessage("容器回来了"),
		]);
		const client = await connect();
		const worker = await createWorker(client);
		okValue(await client.request({ type: "watch", conversationId: worker }));
		await ask(client, worker, "先运行一条命令", "连上了");
		expect(toolResults(client.views.get(worker)).at(-1)).toMatchObject({ name: "bash", isError: false });
		expect(logs.filter((line) => line.startsWith("执行环境："))).toEqual([]);

		// 守护进程已经在容器里运行时把容器停掉。
		await sandbox.stop();
		await ask(client, worker, "容器停了以后再试", "容器停着");
		const [, bash, read, write, search] = toolResults(client.views.get(worker));
		for (const result of [bash, read, write]) {
			expect(result!.isError).toBe(true);
			expect(result!.text).toContain(UNAVAILABLE);
		}
		// 没有退回到在宿主上执行。
		expect(existsSync(join(sandbox.workspace, String(worker), "a.txt"))).toBe(false);
		expect(search).toMatchObject({ name: "web_search", isError: false });
		expect(logs.some((line) => line.startsWith("执行环境：Error:"))).toBe(true);

		await sandbox.start();
		await ask(client, worker, "容器回来以后再试", "容器回来了");
		const last = toolResults(client.views.get(worker)).at(-1);
		expect(last).toMatchObject({ name: "bash", isError: false });
		expect(last!.text).toContain("back");
	}, 90_000);
});
