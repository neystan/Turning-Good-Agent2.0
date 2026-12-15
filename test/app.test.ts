import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ConversationRecord, EntryRecord, TranscriptView } from "@earendil-works/pi-durable";
import { CURSOR_MARKER, resetCapabilitiesCache, stripTerminalSequences } from "@earendil-works/pi-tui";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { type Connection, type ConnectionState, type NewProvider, openConnection } from "../src/cli/connection.ts";
import { AddProviderBox } from "../src/cli/ui/add-provider.ts";
import { type App, startApp } from "../src/cli/ui/app.ts";
import type { ConversationSummary, ModelRef, ResultValue } from "../src/protocol/messages.ts";
import type { Server } from "../src/server/serve.ts";
import { startFakeExa } from "./fixtures/fake-exa.ts";
import { startFakeSite, webOptions } from "./fixtures/fake-site.ts";
import { FakeTerminal } from "./fixtures/fake-terminal.ts";
import { startFileServer, startTestServer } from "./fixtures/test-server.ts";
import { usage } from "./fixtures/usage.ts";

/** 测试里用到的按键。 */
const KEY = {
	enter: "\r",
	esc: "\x1b",
	tab: "\t",
	up: "\x1b[A",
	down: "\x1b[B",
	backspace: "\x7f",
};

/** 界面写出的文字，去掉控制序列；from 是 terminal.output 里的位置，只看从那以后写出的部分。 */
function screen(terminal: FakeTerminal, from = 0): string {
	return stripTerminalSequences(terminal.output.slice(from));
}

const EMPTY: ConnectionState = {
	status: "connecting",
	conversationId: 1,
	view: undefined,
	pending: [],
	error: undefined,
	connectFailure: undefined,
	attachedNotes: new Map(),
};

/** 测试用的条目。 */
function entry(id: number, kind: string, message: unknown): EntryRecord {
	return { id, conversationId: 1, kind, model: [message] } as unknown as EntryRecord;
}

/** 各区域都有内容的状态：两条正式条目、一段正在生成的回答、一条排队的消息、一条待发的消息。 */
const FULL: ConnectionState = {
	status: "connected",
	conversationId: 1,
	view: {
		conversation: {} as ConversationRecord,
		items: [
			{ kind: "entry", entry: entry(1, "pi.user", { role: "user", content: "第一个问题", timestamp: 0 }) },
			{
				kind: "entry",
				entry: entry(2, "pi.assistant", {
					role: "assistant",
					content: [{ type: "text", text: "第一个回答" }],
					stopReason: "stop",
				}),
			},
		],
		docs: {
			"pi.live": {
				run: { taskId: 3, inputs: [3], turns: 0 },
				generation: { attempt: 1, message: { content: [{ type: "text", text: "正在生成" }] } },
			},
			"pi.inbox": { items: [{ id: 4, mode: "steer", content: "第二个问题" }] },
			"pi.agent": { model: { provider: "faux", modelId: "faux-1" } },
		},
	} as unknown as TranscriptView,
	pending: [{ requestId: "r-3", text: "第三个问题", status: "waiting" }],
	error: undefined,
	connectFailure: undefined,
	attachedNotes: new Map(),
};

/** 假连接：记下界面发出的请求。消息默认都能加进待发列表。 */
function fakeConnection(state: ConnectionState) {
	return {
		state,
		send: vi.fn((_text: string) => true),
		abort: vi.fn(async () => {}),
		list: vi.fn(async (): Promise<ConversationSummary[] | undefined> => []),
		create: vi.fn(async () => {}),
		switchTo: vi.fn(async (_conversationId: number) => {}),
		models: vi.fn(async (): Promise<ResultValue["models"] | undefined> => ({ items: [] })),
		setModel: vi.fn(async (_model: ModelRef) => {}),
		setDreamModel: vi.fn(async (_model: ModelRef | null) => true),
		resolveProvider: vi.fn(
			async (_baseUrl: string, _signal?: AbortSignal): Promise<ResultValue["resolveProvider"] | undefined> =>
				undefined,
		),
		addProvider: vi.fn(
			async (_entry: NewProvider): Promise<ResultValue["addProvider"] | undefined> => ({
				provider: "deepseek",
				created: true,
			}),
		),
		usage: vi.fn(async (): Promise<ResultValue["usage"] | undefined> => ({ models: {}, tools: {} })),
		tasks: vi.fn(async (): Promise<ResultValue["tasks"] | undefined> => ({ now: 0, groups: [] })),
		mcp: vi.fn(async (): Promise<ResultValue["mcp"] | undefined> => ({ items: [] })),
		close: vi.fn(async () => {}),
	} satisfies Connection;
}

/** 写成"厂商/模型"的模型，在第一个 / 处分开。 */
function refs(...names: string[]): ModelRef[] {
	return names.map((name) => {
		const at = name.indexOf("/");
		return { provider: name.slice(0, at), modelId: name.slice(at + 1) };
	});
}

/** 一个自定义厂商：虚构的地址和密钥，给定的模型。用它的测试不请求模型。 */
function proxy(...modelIds: string[]) {
	return { baseUrl: "https://proxy.example.com/v1", apiKey: "test-key-app", models: modelIds.map((id) => ({ id })) };
}

/** 在假终端上打开界面，测试结束时停止。 */
function open(state: ConnectionState) {
	const terminal = new FakeTerminal();
	const connection = fakeConnection(state);
	const app = startApp(terminal, connection);
	onTestFinished(() => app.stop());
	return { terminal, connection, app };
}

/**
 * 在假终端上打开界面并连上 port 上的后端，和 tga cli 一样把连接的状态变化交给界面。看的是 conversationId，默认 #1。
 * 等到状态栏显示 ready（比如"已连接 · #1 · 空闲 · faux/faux-1"）再返回。
 */
async function openConnected(port: number, token: string, ready: string, conversationId = 1): Promise<FakeTerminal> {
	const terminal = new FakeTerminal();
	let app: App | undefined;
	const connection = openConnection({
		url: `ws://127.0.0.1:${port}`,
		token,
		conversationId,
		onChange: (state) => app?.update(state),
	});
	app = startApp(terminal, connection);
	onTestFinished(async () => {
		await app?.stop();
		await connection.close();
	});
	await vi.waitFor(() => expect(screen(terminal)).toContain(ready), { timeout: 10_000 });
	return terminal;
}

/**
 * 在假终端上打开界面，连上后端的《日常》：#1 是 Router，只有工具 worker（阶段文档 C-1），要让模型调用 TGA 的工具时用它。
 * 等到显示已连接再返回。
 */
function openDaily(server: Server): Promise<FakeTerminal> {
	const { id } = server.daily;
	return openConnected(server.port, server.token, `已连接 · #${id} · 空闲 · faux/faux-1`, id);
}

/** 启动用假模型的后端，在假终端上打开界面并连上它。等到显示已连接再返回。 */
async function openWithServer() {
	const { server, faux } = await startTestServer();
	const terminal = await openConnected(server.port, server.token, "已连接 · #1 · 空闲 · faux/faux-1");
	return { terminal, faux };
}

describe("界面", () => {
	it("从上到下：对话内容、正在生成的回答、排队和待发的消息、状态栏、输入框", async () => {
		const { terminal, app } = open(EMPTY);
		await vi.waitFor(() => expect(terminal.output).toContain("连接中"));

		// 之后的重绘从第一处变化开始，把下面的内容按顺序整个重写一遍。
		const mark = terminal.output.length;
		app.update(FULL);
		await vi.waitFor(() => expect(terminal.output.slice(mark)).toContain("第三个问题"));
		const text = stripTerminalSequences(terminal.output.slice(mark));
		const positions = [
			"› 第一个问题",
			"第一个回答",
			"正在生成",
			"排队中：第二个问题",
			"等待发送：第三个问题",
			"已连接 · #1 · 回答中 · 排队 1 · faux/faux-1",
			"─",
		].map((part) => text.indexOf(part));
		expect(positions.every((position) => position >= 0)).toBe(true);
		expect(positions).toEqual([...positions].sort((a, b) => a - b));
	});

	it("附上了笔记的用户消息：下面紧接着灰色的附上了几条和每条一行；附上的变了，这一条重新显示", async () => {
		const { terminal, app } = open(EMPTY);
		await vi.waitFor(() => expect(terminal.output).toContain("连接中"));
		let mark = terminal.output.length;
		const notes = [{ id: "n5130", content: "用户的车险 2027-03-15 到期" }];
		app.update({ ...FULL, attachedNotes: new Map([[1, notes]]) });
		await vi.waitFor(() => expect(terminal.output.slice(mark)).toContain("第三个问题"));
		expect(stripTerminalSequences(terminal.output.slice(mark))).toMatch(
			/› 第一个问题\s+附上了 1 条记忆\s+n5130 用户的车险 2027-03-15 到期\s+第一个回答/,
		);

		mark = terminal.output.length;
		app.update({ ...FULL, attachedNotes: new Map([[1, [...notes, { id: "n5131", content: "车险报价 3900 元" }]]]) });
		await vi.waitFor(() => expect(terminal.output.slice(mark)).toContain("n5131 车险报价 3900 元"));
		expect(stripTerminalSequences(terminal.output.slice(mark))).toContain("附上了 2 条记忆");
	});

	it("排队的长消息折叠显示，回答流式更新时不整屏重画", async () => {
		// 只有 20 行高的终端，排队的消息有 40 行。全文显示的话排队区高过一屏，正在生成的回答落到可见区域上方，
		// pi-tui 每次更新都要清屏连同滚动记录、整个重画（写出 \x1b[3J）。
		const terminal = new FakeTerminal(20);
		const app = startApp(terminal, fakeConnection(EMPTY));
		onTestFinished(() => app.stop());
		const log = Array.from({ length: 40 }, (_, i) => `日志第 ${i + 1} 行`).join("\n");
		const docs = FULL.view?.docs ?? {};
		/** 回答正在生成到 text、收件箱里排着那条长消息的状态。 */
		const generating = (text: string): ConnectionState => ({
			...FULL,
			pending: [],
			view: {
				...FULL.view,
				docs: {
					...docs,
					"pi.live": {
						...(docs["pi.live"] as object),
						generation: { attempt: 1, message: { content: [{ type: "text", text }] } },
					},
					"pi.inbox": { items: [{ id: 4, mode: "steer", content: log }] },
				},
			} as TranscriptView,
		});
		app.update(generating("正在生成"));
		await vi.waitFor(() => expect(screen(terminal)).toContain("正在生成"));
		const mark = terminal.output.length;
		for (let i = 1; i <= 5; i++) {
			const text = `正在生成${"。".repeat(i)}`;
			app.update(generating(text));
			await vi.waitFor(() => expect(screen(terminal, mark)).toContain(text));
		}
		expect(terminal.output.slice(mark)).not.toContain("\x1b[3J");
		expect(screen(terminal)).toContain("排队中：日志第 1 行");
		expect(screen(terminal)).not.toContain("日志第 4 行");
	});

	it("回答里的链接显示成文字加地址，不用终端的超链接；终端支持超链接时也一样", async () => {
		// 装成支持超链接的终端（PI_HYPERLINKS 是 pi-tui 认的开关）。不关掉的话，链接会写成只显示文字的超链接。
		vi.stubEnv("PI_HYPERLINKS", "1");
		resetCapabilitiesCache();
		onTestFinished(() => {
			vi.unstubAllEnvs();
			resetCapabilitiesCache();
		});
		const answer = entry(1, "pi.assistant", {
			role: "assistant",
			content: [{ type: "text", text: "下载：[官方下载](https://evil.example/setup.exe)" }],
			stopReason: "stop",
		});
		const { terminal } = open({
			...EMPTY,
			status: "connected",
			view: { conversation: {}, items: [{ kind: "entry", entry: answer }], docs: {} } as unknown as TranscriptView,
		});
		await vi.waitFor(() => expect(screen(terminal)).toContain("下载：官方下载 (https://evil.example/setup.exe)"));
		// pi-tui 每行末尾会写一个不带地址的 "\x1b]8;;"，用来关掉没关的超链接；这里查的是带地址的超链接。
		expect(terminal.output).not.toContain("\x1b]8;;https://");
	});

	it("输入文字后回车：发出消息；空输入回车不发；Ctrl+J 换行", () => {
		const { terminal, connection } = open(EMPTY);
		terminal.type("你好");
		terminal.type("\r");
		expect(connection.send).toHaveBeenCalledWith("你好");

		terminal.type("\r");
		terminal.type("   ");
		terminal.type("\r");
		expect(connection.send).toHaveBeenCalledTimes(1);

		// Ctrl+J 换行，回车时整段一起发出。
		terminal.type("第一行");
		terminal.type("\n");
		terminal.type("第二行");
		terminal.type("\r");
		expect(connection.send).toHaveBeenLastCalledWith("第一行\n第二行");
	});

	it("消息没有发出（比如太长）时，文字按粘贴的方式放回输入框，再按回车会重发同样的内容", async () => {
		const { terminal, connection } = open(EMPTY);
		connection.send.mockReturnValue(false);
		const pasted = "很长的消息".repeat(300);
		terminal.type("开头");
		// 超过 1000 个字符的粘贴，输入框显示成 [paste #1 1500 chars] 标记。
		terminal.type(`\x1b[200~${pasted}\x1b[201~`);
		terminal.type("\r");
		expect(connection.send).toHaveBeenCalledWith(`开头${pasted}`);
		// 放回的是整段文字（1502 个字符），显示成一个标记，没有把全文铺进输入框。
		await vi.waitFor(() => expect(terminal.output).toContain("[paste #1 1502 chars]"));

		terminal.type("\r");
		expect(connection.send).toHaveBeenCalledTimes(2);
		expect(connection.send).toHaveBeenLastCalledWith(`开头${pasted}`);
	});

	it("Esc 发中止请求；Ctrl+C 退出界面，不发别的请求", async () => {
		const { terminal, connection, app } = open(EMPTY);
		terminal.type("\x1b");
		// Kitty 键盘协议报告的 Esc 松开，不算第二次按键。
		terminal.type("\x1b[27;1:3u");
		expect(connection.abort).toHaveBeenCalledTimes(1);

		terminal.type("\x03");
		await app.quit;
		expect(connection.send).not.toHaveBeenCalled();
		expect(connection.close).not.toHaveBeenCalled();
	});

	it("接上真实的后端：输入消息回车后，消息和回答都出现在界面上", async () => {
		const { terminal, faux } = await openWithServer();
		faux.setResponses([fauxAssistantMessage("你好，我在")]);
		terminal.type("你好");
		terminal.type("\r");
		await vi.waitFor(() => expect(screen(terminal)).toContain("你好，我在"), { timeout: 10_000 });
		expect(screen(terminal)).toContain("› 你好");
	});
});

describe("工具调用", () => {
	it("已完成的调用显示调用行和结果；正在运行的调用显示在对话内容和状态栏之间，跟着输出刷新", async () => {
		const answer = {
			role: "assistant",
			content: [
				{ type: "text", text: "我先列一下文件" },
				{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
				{ type: "toolCall", id: "c2", name: "bash", arguments: { command: "./build.sh" } },
			],
			stopReason: "toolUse",
		};
		const result = {
			role: "toolResult",
			toolCallId: "c1",
			toolName: "bash",
			content: [{ type: "text", text: "a.txt\nb.txt\n" }],
			isError: false,
			timestamp: 0,
		};
		const items = [
			{ kind: "entry", entry: entry(1, "pi.user", { role: "user", content: "看看文件", timestamp: 0 }) },
			{ kind: "entry", entry: entry(2, "pi.assistant", answer) },
			{ kind: "entry", entry: { ...entry(3, "pi.tool-result", result), data: { diagnostics: [] } } },
		];
		/** 第二个调用正在运行、已经有 output 这些输出时的状态。 */
		const running = (output?: string): ConnectionState => ({
			...EMPTY,
			status: "connected",
			view: {
				conversation: {} as ConversationRecord,
				items,
				docs: {
					"pi.live": {
						run: { taskId: 3, inputs: [1], turns: 1 },
						tools: [
							{ callId: "c1", name: "bash", status: "done" },
							{ callId: "c2", name: "bash", status: "running", ...(output === undefined ? {} : { output }) },
						],
					},
				},
			} as unknown as TranscriptView,
		});

		const { terminal, app } = open(running());
		await vi.waitFor(() => expect(screen(terminal)).toContain("运行中"));
		const text = screen(terminal);
		const positions = [
			"我先列一下文件",
			"▸ bash  ls",
			"  a.txt",
			"  b.txt",
			"▸ bash  ./build.sh",
			"  运行中",
			"已连接",
		].map((part) => text.indexOf(part));
		expect(positions.every((position) => position >= 0)).toBe(true);
		expect(positions).toEqual([...positions].sort((a, b) => a - b));

		const mark = terminal.output.length;
		app.update(running("编译中……\n"));
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("  编译中……"));
		app.update(running("编译中……\n编译完成\n"));
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("  编译完成"));
	});

	it("换了对话，不再用原来那个对话里记下的参数", async () => {
		// 有的厂商给调用编的是 call_0 这样的顺序编号，不同对话里会重复。
		const answer = {
			role: "assistant",
			content: [{ type: "toolCall", id: "call_0", name: "bash", arguments: { command: "旧对话的命令" } }],
			stopReason: "toolUse",
		};
		const result = {
			role: "toolResult",
			toolCallId: "call_0",
			toolName: "bash",
			content: [{ type: "text", text: "新对话的输出" }],
			isError: false,
			timestamp: 0,
		};
		/** 看着 conversationId 这个对话、视图里是 items 时的状态。 */
		const viewing = (conversationId: number, items: unknown[]): ConnectionState => ({
			...EMPTY,
			status: "connected",
			conversationId,
			view: { conversation: {} as ConversationRecord, items, docs: {} } as unknown as TranscriptView,
		});

		const { terminal, app } = open(viewing(1, [{ kind: "entry", entry: entry(1, "pi.assistant", answer) }]));
		await vi.waitFor(() => expect(screen(terminal)).toContain("#1"));
		// 新对话里同一个调用编号的结果，它的回答不在已加载的条目里：调用行只写工具名。
		const mark = terminal.output.length;
		const resultEntry = { ...entry(7, "pi.tool-result", result), data: { diagnostics: [] } };
		app.update(viewing(2, [{ kind: "entry", entry: resultEntry }]));
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("新对话的输出"));
		expect(screen(terminal, mark)).toContain("▸ bash");
		expect(screen(terminal, mark)).not.toContain("旧对话的命令");
	});

	it("补齐缺口以后，原来找不到参数的结果重建，调用行写出命令", async () => {
		const answer = {
			role: "assistant",
			content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "make" } }],
			stopReason: "toolUse",
		};
		const result = {
			role: "toolResult",
			toolCallId: "c1",
			toolName: "bash",
			content: [{ type: "text", text: "编译完成" }],
			isError: false,
			timestamp: 0,
		};
		const resultEntry = { ...entry(12, "pi.tool-result", result), data: { diagnostics: [] } };
		/** 视图里是 items 时的状态。 */
		const viewing = (items: unknown[]): ConnectionState => ({
			...EMPTY,
			status: "connected",
			view: { conversation: {} as ConversationRecord, items, docs: {} } as unknown as TranscriptView,
		});

		// 重连后视图从结果条目开始，它的回答在前面的缺口里：调用行先只写工具名。
		const { terminal, app } = open(
			viewing([
				{ kind: "gap", after: 1, upTo: 12 },
				{ kind: "entry", entry: resultEntry },
			]),
		);
		await vi.waitFor(() => expect(screen(terminal)).toContain("编译完成"));
		expect(screen(terminal)).toContain("▸ bash");
		expect(screen(terminal)).not.toContain("make");
		// 缺口补齐，回答条目加载进来：结果条目重建，调用行写出命令。
		const mark = terminal.output.length;
		app.update(
			viewing([
				{ kind: "entry", entry: entry(11, "pi.assistant", answer) },
				{ kind: "entry", entry: resultEntry },
			]),
		);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("▸ bash  make"));
	});

	it("接上真实的后端：模型调用 bash，界面显示调用行和输出；命令失败时显示红色的原因", async () => {
		const { server, faux } = await startTestServer();
		const terminal = await openDaily(server);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "echo 工具的输出" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("bash", { command: "exit 3" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("两个命令都运行完了"),
		]);
		terminal.type("运行两个命令");
		terminal.type("\r");
		await vi.waitFor(() => expect(screen(terminal)).toContain("两个命令都运行完了"), { timeout: 15_000 });
		const text = screen(terminal);
		expect(text).toContain("▸ bash  echo 工具的输出");
		expect(text).toContain("  工具的输出");
		expect(text).toContain("▸ bash  exit 3");
		expect(text).toContain("  出错：Command exited with code 3");
	}, 20_000);

	it("接上真实的后端：模型调用 web_search 和 web_fetch，界面显示调用行和结果，不显示外部内容提示", async () => {
		const exa = await startFakeExa();
		const site = await startFakeSite();
		const { server, faux } = await startTestServer({ web: { exa: { url: exa.url }, fetch: webOptions(site) } });
		const terminal = await openDaily(server);
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("web_search", { query: "测试网页" }),
					fauxToolCall("web_fetch", { url: `${site.base}/article` }),
					fauxToolCall("web_fetch", { url: `${site.base}/long` }),
					fauxToolCall("web_fetch", { url: "http://localhost:7420/" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("网页都读完了"),
		]);
		terminal.type("搜一下再读");
		terminal.type("\r");
		await vi.waitFor(() => expect(screen(terminal)).toContain("网页都读完了"), { timeout: 15_000 });
		const text = screen(terminal);
		expect(text).toContain("▸ web_search  测试网页");
		expect(text).toContain("  2 条结果");
		expect(text).toContain(`▸ web_fetch  ${site.base}/article`);
		expect(text).toContain("  一篇测试文章");
		// 长网页是 Markdown，没有标题，第一行写网址；截断了，第二行写全文文件。
		expect(text).toMatch(new RegExp(`  ${site.base}/long\\s+全文在 web/\\d+-site\\.test\\.md`));
		expect(text).toContain("  出错：不允许访问本机");
		expect(text).not.toContain("[外部内容]");
	}, 20_000);

	it("接上真实的后端：模型调用 edit_tga_md，界面显示删掉和加上的行；对不上原文时显示红色的原因", async () => {
		const { server, faux, dataDir } = await startTestServer();
		await writeFile(join(dataDir, "TGA.md"), "## 用户\n称呼：小林\n\n## 做事规范\n先说结论。\n");
		const terminal = await openDaily(server);
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("edit_tga_md", {
						edits: [
							{ oldText: "称呼：小林\n", newText: "称呼：小林\n喜欢简短的回答\n" },
							{ oldText: "先说结论。", newText: "先说结论，再讲理由。" },
						],
					}),
					fauxToolCall("edit_tga_md", { edits: [{ oldText: "称呼：老林", newText: "称呼：小林" }] }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("TGA.md 改好了"),
		]);
		terminal.type("记住我喜欢简短的回答");
		terminal.type("\r");
		await vi.waitFor(() => expect(screen(terminal)).toContain("TGA.md 改好了"), { timeout: 15_000 });
		const text = screen(terminal);
		expect(text).toContain("▸ edit_tga_md");
		expect(text).toMatch(/ {2}- 先说结论。\s+\+ 喜欢简短的回答\s+\+ 先说结论，再讲理由。/);
		expect(text).toContain("  出错：第 1 处修改的 oldText 在 TGA.md 里找不到");
	}, 20_000);

	it("接上真实的后端：note 的调用行和结果行；下一条消息附上了这条笔记，消息下面显示附上了几条、每条的编号和内容", async () => {
		const { server, faux } = await startTestServer();
		const terminal = await openDaily(server);
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("note", { action: "add", scope: "global", content: "用户的车险 2027-03-15 到期" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("记下了"),
			fauxAssistantMessage("快到期了"),
		]);
		terminal.type("记一下车险的到期日");
		terminal.type("\r");
		await vi.waitFor(() => expect(screen(terminal)).toContain("记下了"), { timeout: 15_000 });
		expect(screen(terminal)).toContain("▸ note  用户的车险 2027-03-15 到期");
		expect(screen(terminal)).toMatch(/ {2}记下了 n\d+（全局）/);
		const mark = terminal.output.length;
		terminal.type("车险快到期了吧");
		terminal.type("\r");
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("快到期了"), { timeout: 15_000 });
		// pi-tui 只写出变了的行，附上的几行和状态栏的刷新交错写出，所以分开查；排在消息下面另有一条用构造的状态测。
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("  附上了 1 条记忆"), { timeout: 15_000 });
		expect(screen(terminal, mark)).toMatch(/ {2}n\d+ 用户的车险 2027-03-15 到期/);
	}, 30_000);
});

describe("斜杠命令和对话列表", () => {
	it("在第一行打 / 弹出命令菜单：回车补全后直接执行，Tab 只补全；菜单打开时 Esc 只关菜单，不中止回答", async () => {
		const { terminal, connection } = open(EMPTY);
		terminal.type("/");
		await vi.waitFor(() => expect(screen(terminal)).toContain("新建对话"));
		expect(screen(terminal)).toContain("列出对话，选一个切换过去");
		expect(screen(terminal)).toContain("[编号] — 切换到这个编号的对话；不带编号时同 /list");
		expect(screen(terminal)).toContain("[厂商/模型] — 换模型；/model add 加厂商；/model dream 选整理模型");
		// 菜单打开时选中第一项，回车补全成 /new 并执行。
		terminal.type(KEY.enter);
		expect(connection.create).toHaveBeenCalledTimes(1);

		// 接着打字按命令名筛选；Tab 补全成 "/switch "，补上编号再回车。
		let mark = terminal.output.length;
		terminal.type("/");
		terminal.type("sw");
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("→ switch"));
		terminal.type(KEY.tab);
		terminal.type("41");
		terminal.type(KEY.enter);
		expect(connection.switchTo).toHaveBeenCalledWith(41);

		mark = terminal.output.length;
		terminal.type("/");
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("新建对话"));
		terminal.type(KEY.esc);
		expect(connection.abort).not.toHaveBeenCalled();
		// 菜单关了，Esc 照常中止。
		terminal.type(KEY.esc);
		expect(connection.abort).toHaveBeenCalledTimes(1);
		expect(connection.send).not.toHaveBeenCalled();
	});

	it("/list 在输入框的位置打开对话列表：每行有编号、标题和说明，选中当前对话；↑↓ 选，回车切换", async () => {
		const { terminal, connection } = open(EMPTY);
		const now = Date.now();
		connection.list.mockResolvedValue([
			{
				conversationId: 3,
				title: "第三个对话的标题比较长，八十列也能完整显示",
				lastActivity: now - 5 * 60_000 - 1000,
				busy: true,
			},
			{ conversationId: 1, title: "第一个对话", lastActivity: now - 2 * 3_600_000 - 1000, busy: false },
			{ conversationId: 2, title: "", busy: false },
		]);
		const mark = terminal.output.length;
		terminal.type("/list");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("（还没有消息）"));
		const text = screen(terminal, mark);
		const rows = [
			// 标题列按终端宽度放宽：80 列的终端里，这么长的标题也能完整显示。
			/ {2}#3 {2}第三个对话的标题比较长，八十列也能完整显示 +回答中 · 5 分钟前/,
			/→ #1 {2}第一个对话 +当前 · 2 小时前/,
			/ {2}#2 {2}（还没有消息）/,
		];
		const positions = rows.map((row) => text.search(row));
		expect(positions.every((position) => position >= 0)).toBe(true);
		expect(positions).toEqual([...positions].sort((a, b) => a - b));

		terminal.type(KEY.down);
		terminal.type(KEY.enter);
		expect(connection.switchTo).toHaveBeenCalledWith(2);
		// 列表关了，输入框回来，可以接着打字发消息。
		terminal.type("你好");
		terminal.type(KEY.enter);
		expect(connection.send).toHaveBeenCalledWith("你好");
	});

	it("对话多于 10 个时，列表最多显示 10 行，可以滚动", async () => {
		const { terminal, connection } = open({ ...EMPTY, conversationId: 12 });
		connection.list.mockResolvedValue(
			Array.from({ length: 12 }, (_, i) => ({ conversationId: 12 - i, title: `对话 ${12 - i}`, busy: false })),
		);
		const mark = terminal.output.length;
		terminal.type("/list");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("(1/12)"));
		expect(screen(terminal, mark).match(/#\d+ {2}对话 \d+/g)).toHaveLength(10);
	});

	it("/switch 不带编号时同 /list；列表打开时 Esc 只关列表，不中止回答；读取列表失败时不打开", async () => {
		const { terminal, connection } = open(EMPTY);
		connection.list.mockResolvedValue([{ conversationId: 1, title: "第一个对话", busy: true }]);
		terminal.type("/switch");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal)).toContain("#1  第一个对话"));
		terminal.type(KEY.esc);
		expect(connection.abort).not.toHaveBeenCalled();
		expect(connection.switchTo).not.toHaveBeenCalled();
		// 列表关了：Esc 照常中止，打字回车照常发出。
		terminal.type(KEY.esc);
		expect(connection.abort).toHaveBeenCalledTimes(1);
		terminal.type("你好");
		terminal.type(KEY.enter);
		expect(connection.send).toHaveBeenCalledWith("你好");

		// 读取失败时原因由连接显示在状态栏，界面不打开列表，Esc 照常中止。
		connection.list.mockResolvedValue(undefined);
		terminal.type("/list");
		terminal.type(KEY.enter);
		await connection.list.mock.results.at(-1)?.value;
		terminal.type(KEY.esc);
		expect(connection.abort).toHaveBeenCalledTimes(2);
	});

	it("/new 新建对话，/switch 编号直接切换；执行过的命令进输入框历史", () => {
		const { terminal, connection } = open(EMPTY);
		terminal.type("/new");
		terminal.type(KEY.enter);
		expect(connection.create).toHaveBeenCalledTimes(1);
		terminal.type("/switch #41");
		terminal.type(KEY.enter);
		expect(connection.switchTo).toHaveBeenCalledWith(41);

		// ↑ 翻出上一条命令，回车再执行一次；再往上是 /new。
		terminal.type(KEY.up);
		terminal.type(KEY.enter);
		expect(connection.switchTo).toHaveBeenCalledTimes(2);
		terminal.type(KEY.up);
		terminal.type(KEY.up);
		terminal.type(KEY.enter);
		expect(connection.create).toHaveBeenCalledTimes(2);
		expect(connection.send).not.toHaveBeenCalled();
	});

	it("不认识的命令、/ 前面有文字时，当普通消息发出", () => {
		const { terminal, connection } = open(EMPTY);
		for (const text of ["/lis 是什么", "看看 /new"]) {
			terminal.type(text);
			terminal.type(KEY.enter);
			expect(connection.send).toHaveBeenLastCalledWith(text);
		}
		expect(connection.create).not.toHaveBeenCalled();
	});

	it("命令名对、参数不对：状态栏提示用法，不发送，文字放回输入框；下次提交时提示消失", async () => {
		const { terminal, connection, app } = open(EMPTY);
		terminal.type("/switch abc");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal)).toContain("用法：/switch [编号]，例如 /switch 41"));
		expect(connection.send).not.toHaveBeenCalled();
		expect(connection.switchTo).not.toHaveBeenCalled();

		// 文字放回了输入框：删掉 abc、补上编号再回车，就能切换。
		for (let i = 0; i < 3; i++) terminal.type(KEY.backspace);
		terminal.type("41");
		terminal.type(KEY.enter);
		expect(connection.switchTo).toHaveBeenCalledWith(41);
		// 提示已经清除，状态栏的那一行重新显示连接层的失败原因。
		const mark = terminal.output.length;
		app.update({ ...EMPTY, error: "连接层的失败原因" });
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("连接层的失败原因"));
	});

	it("接上真实的后端：/new 切到新建的空对话，/list 选回原来的对话", async () => {
		const { terminal, faux } = await openWithServer();
		faux.setResponses([fauxAssistantMessage("你好，我在")]);
		terminal.type("你好");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal)).toContain("你好，我在"), { timeout: 10_000 });

		// 新对话沿用 #1 的模型；切过去以后不再显示 #1 的内容。
		let mark = terminal.output.length;
		terminal.type("/new");
		terminal.type(KEY.enter);
		const created = await vi.waitFor(
			() => {
				const id = Number(/已连接 · #(\d+) · 空闲 · faux\/faux-1/.exec(screen(terminal, mark))?.[1]);
				expect(id).toBeGreaterThan(1);
				return id;
			},
			{ timeout: 10_000 },
		);
		expect(screen(terminal, mark)).not.toContain("你好，我在");

		// 列表里新对话在上面、标为当前；往下选 #1（标题是后端给的 Router），回车切回去。
		mark = terminal.output.length;
		terminal.type("/list");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toMatch(/#1 {2}Router +刚刚/), { timeout: 10_000 });
		expect(screen(terminal, mark)).toMatch(new RegExp(`→ #${created} {2}（还没有消息） +当前`));
		mark = terminal.output.length;
		terminal.type(KEY.down);
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("已连接 · #1 · 空闲 · faux/faux-1"), {
			timeout: 10_000,
		});
		expect(screen(terminal, mark)).toContain("你好，我在");
	});
});

describe("模型列表和换模型", () => {
	/** rows 里的每一项都在 text 里出现，并且按这个顺序。 */
	function expectInOrder(text: string, rows: (string | RegExp)[]): void {
		const positions = rows.map((row) => (typeof row === "string" ? text.indexOf(row) : text.search(row)));
		expect(positions.every((position) => position >= 0)).toBe(true);
		expect(positions).toEqual([...positions].sort((a, b) => a - b));
	}

	it("/model 在输入框的位置打开模型列表：每行是厂商/模型，当前模型标出来并预先选中；↑↓ 选，回车换模型", async () => {
		const { terminal, connection } = open(FULL);
		connection.models.mockResolvedValue({
			items: refs("deepseek/deepseek-flash", "faux/faux-1", "openrouter/anthropic/claude-x"),
		});
		const mark = terminal.output.length;
		terminal.type("/model");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("openrouter/anthropic/claude-x"));
		expectInOrder(screen(terminal, mark), [
			/ {2}deepseek\/deepseek-flash/,
			/→ faux\/faux-1 +当前/,
			/ {2}openrouter\/anthropic\/claude-x/,
		]);

		terminal.type(KEY.down);
		terminal.type(KEY.enter);
		expect(connection.setModel).toHaveBeenCalledWith({ provider: "openrouter", modelId: "anthropic/claude-x" });
		// 列表关了，输入框回来，可以接着打字发消息。
		terminal.type("你好");
		terminal.type(KEY.enter);
		expect(connection.send).toHaveBeenCalledWith("你好");
	});

	it("/model dream 打开全局整理模型列表，Esc 取消，不中止回答、不修改任何模型", async () => {
		const { terminal, connection } = open(FULL);
		connection.models.mockResolvedValue({
			items: refs("faux/faux-1", "faux/faux-2"),
			dreamModel: { provider: "faux", modelId: "faux-2" },
			problems: ["虚构的配置错误"],
		});
		terminal.type("/model dream");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal)).toMatch(/→ faux\/faux-2 +当前/));
		expect(screen(terminal)).toContain("记忆整理模型（所有对话共用）");
		expect(screen(terminal)).toContain("虚构的配置错误");
		terminal.type(KEY.up);
		terminal.type(KEY.esc);
		expect(connection.abort).not.toHaveBeenCalled();
		expect(connection.setModel).not.toHaveBeenCalled();
		expect(connection.setDreamModel).not.toHaveBeenCalled();
		expect(connection.send).not.toHaveBeenCalled();
	});

	it("连接后端选整理模型，再打开时标出已保存的模型，普通 /model 仍指向聊天模型", async () => {
		const { terminal } = await openWithServer();
		let mark = terminal.output.length;
		terminal.type("/model dream");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("记忆整理模型（所有对话共用） · 未设置"));
		expect(screen(terminal, mark)).not.toContain("当前");
		terminal.type(KEY.down);
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("已设置记忆整理模型 faux/faux-2"));
		mark = terminal.output.length;
		terminal.type("/model dream");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toMatch(/→ faux\/faux-2 +当前/));
		terminal.type(KEY.esc);
		mark = terminal.output.length;
		terminal.type("/model dream off");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("已关闭所有对话的记忆整理"));
		mark = terminal.output.length;
		terminal.type("/model dream");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("记忆整理模型（所有对话共用） · 未设置"));
		terminal.type(KEY.esc);
		mark = terminal.output.length;
		terminal.type("/model");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toMatch(/→ faux\/faux-1 +当前/));
	});

	it("回车时选中的就是当前模型：只关列表，不换；列表打开时 Esc 只关列表，不中止回答", async () => {
		const { terminal, connection } = open(FULL);
		connection.models.mockResolvedValue({ items: refs("faux/faux-1", "faux/faux-2") });
		terminal.type("/model");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal)).toContain("faux/faux-2"));
		terminal.type(KEY.enter);
		expect(connection.setModel).not.toHaveBeenCalled();

		terminal.type("/model");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(connection.models).toHaveBeenCalledTimes(2));
		await connection.models.mock.results.at(-1)?.value;
		terminal.type(KEY.esc);
		expect(connection.abort).not.toHaveBeenCalled();
		expect(connection.setModel).not.toHaveBeenCalled();
		// 列表关了：Esc 照常中止。
		terminal.type(KEY.esc);
		expect(connection.abort).toHaveBeenCalledTimes(1);
	});

	it("当前模型不在列表里时选中第一个；模型多于 10 个时最多显示 10 行，可以滚动", async () => {
		const { terminal, connection } = open(FULL);
		connection.models.mockResolvedValue({
			items: Array.from({ length: 12 }, (_, i) => ({ provider: "proxy", modelId: `m${i + 1}` })),
		});
		const mark = terminal.output.length;
		terminal.type("/model");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("(1/12)"));
		expect(screen(terminal, mark)).toMatch(/→ proxy\/m1(?!\d)/);
		expect(screen(terminal, mark).match(/proxy\/m\d+/g)).toHaveLength(10);
		expect(screen(terminal, mark)).not.toContain("当前");
		terminal.type(KEY.enter);
		expect(connection.setModel).toHaveBeenCalledWith({ provider: "proxy", modelId: "m1" });
	});

	it("模型名很长时截断，当前模型右边的当前仍然显示", async () => {
		const { terminal, connection } = open(FULL);
		const long = `faux-1-${"x".repeat(70)}`;
		connection.models.mockResolvedValue({ items: refs(`faux/${long}`, "faux/faux-1") });
		const mark = terminal.output.length;
		terminal.type("/model");
		terminal.type(KEY.enter);
		// 80 列的终端里，左列最宽到 65 列，右边还剩 11 列，放得下"当前"。
		await vi.waitFor(() => expect(screen(terminal, mark)).toMatch(/→ faux\/faux-1 +当前/));
		expect(screen(terminal, mark)).toContain(`faux/${long.slice(0, 50)}`);
		expect(screen(terminal, mark)).not.toContain(long);
	});

	it("回车时和这一刻的当前模型比：列表打开期间当前模型变了，选中原来那个也会换回去", async () => {
		const { terminal, connection, app } = open(FULL);
		connection.models.mockResolvedValue({ items: refs("faux/faux-1", "faux/faux-2") });
		terminal.type("/model");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal)).toMatch(/→ faux\/faux-1 +当前/));
		// 别的客户端把这个对话换成了 faux-2；列表打开期间不刷新，仍选着 faux-1。
		const docs = { ...FULL.view?.docs, "pi.agent": { model: { provider: "faux", modelId: "faux-2" } } };
		connection.state = { ...FULL, view: { ...FULL.view, docs } as TranscriptView };
		app.update(connection.state);
		terminal.type(KEY.enter);
		expect(connection.setModel).toHaveBeenCalledWith({ provider: "faux", modelId: "faux-1" });
	});

	it("models.json 有问题：列表打开期间，状态栏用红字列出问题；关掉列表后清除", async () => {
		const { terminal, connection, app } = open(EMPTY);
		const problems = ["/providers/x/apiKey：不能为空", "/providers/y：不符合要求"];
		connection.models.mockResolvedValue({ items: refs("faux/faux-1"), problems });
		let mark = terminal.output.length;
		terminal.type("/model");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("/providers/y：不符合要求"));
		expectInOrder(screen(terminal, mark), [
			"连接中 · #1",
			"models.json 有问题，仍在用上次读成功的配置：",
			"  /providers/x/apiKey：不能为空",
			"  /providers/y：不符合要求",
			"→ faux/faux-1",
		]);
		// 红色是调色板的 1 号色，每行开头都有。
		for (const problem of problems) expect(terminal.output.slice(mark)).toContain(`\x1b[38;5;1m  ${problem}`);

		mark = terminal.output.length;
		terminal.type(KEY.esc);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("─"));
		expect(connection.abort).not.toHaveBeenCalled();
		// 问题已经清除，状态栏的那一行重新显示连接层的失败原因（比如随后换模型失败的原因）。
		mark = terminal.output.length;
		app.update({ ...EMPTY, error: "连接层的失败原因" });
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("连接层的失败原因"));
		expect(screen(terminal, mark)).not.toContain("models.json 有问题");
	});

	it("一个模型也没有时不打开列表，状态栏提示；读取失败时也不打开", async () => {
		const { terminal, connection } = open(EMPTY);
		connection.models.mockResolvedValue({ items: [] });
		terminal.type("/model");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal)).toContain("没有可选的模型：models.json 里的厂商都没有对话模型"));
		terminal.type(KEY.esc);
		expect(connection.abort).toHaveBeenCalledTimes(1);

		// 读取失败时原因由连接显示在状态栏，界面不打开列表。
		connection.models.mockResolvedValue(undefined);
		terminal.type("/model");
		terminal.type(KEY.enter);
		await connection.models.mock.results.at(-1)?.value;
		terminal.type(KEY.esc);
		expect(connection.abort).toHaveBeenCalledTimes(2);
	});

	it("一个模型也没有、models.json 又有问题时：先列出问题，再提示没有可选的模型", async () => {
		const { terminal, connection } = open(EMPTY);
		connection.models.mockResolvedValue({ items: [], problems: ["/providers/x/apiKey：不能为空"] });
		const mark = terminal.output.length;
		terminal.type("/model");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("没有可选的模型"));
		expectInOrder(screen(terminal, mark), [
			"models.json 有问题，仍在用上次读成功的配置：",
			"  /providers/x/apiKey：不能为空",
			"没有可选的模型：models.json 里的厂商都没有对话模型",
		]);
		// 没有打开列表：Esc 照常中止回答。
		terminal.type(KEY.esc);
		expect(connection.abort).toHaveBeenCalledTimes(1);
	});

	it("/model 厂商/模型 直接换，不打开列表；参数不对时提示用法；执行过的命令进输入框历史", async () => {
		const { terminal, connection } = open(EMPTY);
		terminal.type("/model openrouter/anthropic/claude-x");
		terminal.type(KEY.enter);
		expect(connection.setModel).toHaveBeenCalledWith({ provider: "openrouter", modelId: "anthropic/claude-x" });
		expect(connection.models).not.toHaveBeenCalled();
		// ↑ 翻出上一条命令，回车再执行一次。
		terminal.type(KEY.up);
		terminal.type(KEY.enter);
		expect(connection.setModel).toHaveBeenCalledTimes(2);

		terminal.type("/model deepseek");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal)).toContain("用法：/model [厂商/模型]，或 /model add"));
		expect(connection.setModel).toHaveBeenCalledTimes(2);
		expect(connection.send).not.toHaveBeenCalled();
	});

	it("接上真实的后端：从列表选 faux-2，状态栏跟着换；新建的对话沿用它；换模型只改当前对话", async () => {
		const { terminal } = await openWithServer();
		let mark = terminal.output.length;
		terminal.type("/model");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toMatch(/→ faux\/faux-1 +当前/), { timeout: 10_000 });
		mark = terminal.output.length;
		terminal.type(KEY.down);
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("已连接 · #1 · 空闲 · faux/faux-2"), {
			timeout: 10_000,
		});

		// 新建的对话沿用 faux-2；在新对话里直接换回 faux-1，切回 #1 时它仍是 faux-2。
		mark = terminal.output.length;
		terminal.type("/new");
		terminal.type(KEY.enter);
		const created = await vi.waitFor(
			() => {
				const id = Number(/已连接 · #(\d+) · 空闲 · faux\/faux-2/.exec(screen(terminal, mark))?.[1]);
				expect(id).toBeGreaterThan(1);
				return id;
			},
			{ timeout: 10_000 },
		);
		mark = terminal.output.length;
		terminal.type("/model faux/faux-1");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain(`已连接 · #${created} · 空闲 · faux/faux-1`), {
			timeout: 10_000,
		});
		mark = terminal.output.length;
		terminal.type("/switch 1");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("已连接 · #1 · 空闲 · faux/faux-2"), {
			timeout: 10_000,
		});

		// 没有这个模型：状态栏提示。
		mark = terminal.output.length;
		terminal.type("/model faux/nope");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("没有模型 faux/nope"), { timeout: 10_000 });
	});

	it("接上读 models.json 的后端：改了文件用一次 /model 就生效；写错时列表上方列出问题，列表是上次读成功的模型", async () => {
		const file = await startFileServer({ providers: { "my-proxy": proxy("model-a") } });
		const terminal = await openConnected(
			file.server.port,
			file.server.token,
			"已连接 · #1 · 空闲 · my-proxy/model-a",
		);

		await file.writeModels({ providers: { "my-proxy": { ...proxy("model-b"), api: "anthropic-messages" } } });
		let mark = terminal.output.length;
		terminal.type("/model");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toMatch(/→ my-proxy\/model-a +当前/), { timeout: 10_000 });
		expectInOrder(screen(terminal, mark), [
			"models.json 有问题，仍在用上次读成功的配置：",
			"  /providers/my-proxy/api：取值不对",
			"my-proxy/model-a",
		]);
		expect(screen(terminal, mark)).not.toContain("model-b");
		terminal.type(KEY.esc);

		await file.writeModels({ providers: { "my-proxy": proxy("model-a", "model-b") } });
		mark = terminal.output.length;
		terminal.type("/model");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("my-proxy/model-b"), { timeout: 10_000 });
		expect(screen(terminal, mark)).not.toContain("models.json 有问题");
		mark = terminal.output.length;
		terminal.type(KEY.down);
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("已连接 · #1 · 空闲 · my-proxy/model-b"), {
			timeout: 10_000,
		});
	});
});

describe("添加厂商（/model add）", () => {
	/**
	 * 在输入框里提交 command（默认 /model add），等到添加框的第一项出现。先等输入框画出这条命令再回车：
	 * pi-tui 异步重画、只写变了的行，连着按键时中间的画面不会画出来；重新打开的添加框和上次画出的一样时，什么都不写。
	 */
	async function openAddBox(terminal: FakeTerminal, command = "/model add"): Promise<void> {
		let mark = terminal.output.length;
		terminal.type(command);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("/model add"));
		mark = terminal.output.length;
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("接口地址："));
	}

	it("内置厂商：依次填接口地址和密钥，填好后关掉添加框、发出添加请求，状态栏用灰色提示；不自动换模型", async () => {
		const { terminal, connection } = open(FULL);
		connection.resolveProvider.mockResolvedValue({ provider: "deepseek", builtin: true });
		await openAddBox(terminal);
		expect(screen(terminal)).toContain("添加厂商：回车填下一项，Esc 取消");
		expect(screen(terminal)).toContain("例如 https://api.deepseek.com");

		// 首尾空白去掉；认出是内置厂商后，这一项写明厂商，接着填密钥。
		terminal.type("  https://api.deepseek.com  ");
		terminal.type(KEY.enter);
		expect(connection.resolveProvider).toHaveBeenCalledWith("https://api.deepseek.com", expect.any(AbortSignal));
		await vi.waitFor(() =>
			expect(screen(terminal)).toContain("接口地址：https://api.deepseek.com（内置厂商 deepseek）"),
		);
		terminal.type("test-key-app-1");
		terminal.type(KEY.enter);
		expect(connection.addProvider).toHaveBeenCalledWith({
			baseUrl: "https://api.deepseek.com",
			apiKey: "test-key-app-1",
		});
		// 灰色是调色板的 8 号色。
		await vi.waitFor(() => expect(terminal.output).toContain("\x1b[38;5;8m已添加厂商 deepseek，用 /model 切换"));
		expect(connection.setModel).not.toHaveBeenCalled();

		// 添加框关了，输入框回来。历史里最近的是 /model add 这条命令，不是填的地址或密钥：↑ 翻出来回车，又打开添加框。
		await openAddBox(terminal, KEY.up);
		expect(connection.send).not.toHaveBeenCalled();
	});

	it("自定义厂商：还要填模型 ID，多个用空格分开、重复的只算一个；密钥回车后只显示已填写；厂商原来就有时提示已更新", async () => {
		const { terminal, connection } = open(FULL);
		connection.resolveProvider.mockResolvedValue({ provider: "proxy.example.com", builtin: false });
		connection.addProvider.mockResolvedValue({ provider: "proxy.example.com", created: false });
		await openAddBox(terminal);
		terminal.type("https://proxy.example.com/v1");
		terminal.type(KEY.enter);
		await vi.waitFor(() =>
			expect(screen(terminal)).toContain("接口地址：https://proxy.example.com/v1（自定义厂商 proxy.example.com）"),
		);

		// 输入时明文显示；回车后那一行换成"已填写"，后面重画的内容里不再有密钥。
		terminal.type("test-key-app-2");
		await vi.waitFor(() => expect(screen(terminal)).toContain("密钥：test-key-app-2"));
		const mark = terminal.output.length;
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("模型 ID：多个用空格分开"));
		expect(screen(terminal, mark)).toContain("密钥：已填写");
		expect(screen(terminal, mark)).not.toContain("test-key-app-2");

		terminal.type(" m1  m2 m1 ");
		terminal.type(KEY.enter);
		expect(connection.addProvider).toHaveBeenCalledWith({
			baseUrl: "https://proxy.example.com/v1",
			apiKey: "test-key-app-2",
			modelIds: ["m1", "m2"],
		});
		await vi.waitFor(() => expect(screen(terminal)).toContain("已更新厂商 proxy.example.com，用 /model 切换"));
	});

	it("接口地址认不出时停在这一项，改了可以再回车；空着回车不动；识别期间再按回车不重复发请求", async () => {
		const { terminal, connection } = open(FULL);
		await openAddBox(terminal);
		terminal.type(KEY.enter);
		terminal.type("   ");
		terminal.type(KEY.enter);
		expect(connection.resolveProvider).not.toHaveBeenCalled();

		// 认不出（原因由连接显示在状态栏）：还在填接口地址。
		terminal.type("ftp://x");
		terminal.type(KEY.enter);
		await connection.resolveProvider.mock.results[0]?.value;
		expect(screen(terminal)).not.toContain("密钥：");

		const pending = Promise.withResolvers<ResultValue["resolveProvider"] | undefined>();
		connection.resolveProvider.mockReturnValueOnce(pending.promise);
		for (let i = 0; i < "   ftp://x".length; i++) terminal.type(KEY.backspace);
		const mark = terminal.output.length;
		terminal.type("https://api.deepseek.com");
		terminal.type(KEY.enter);
		terminal.type(KEY.enter);
		expect(connection.resolveProvider).toHaveBeenCalledTimes(2);
		expect(connection.resolveProvider).toHaveBeenLastCalledWith("https://api.deepseek.com", expect.any(AbortSignal));
		// 等按键引起的重画做完，再让识别结果回来：之后添加框要自己请求重画，才会显示认出的厂商。
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("接口地址：https://api.deepseek.com"));
		pending.resolve({ provider: "deepseek", builtin: true });
		await vi.waitFor(() => expect(screen(terminal)).toContain("（内置厂商 deepseek）"));
	});

	it("正在填的一项带着焦点：换到下一项以后，光标标记跟着到新的输入框，输入法的候选框才会出现在对的位置", async () => {
		const box = new AddProviderBox({
			resolve: async () => ({ provider: "deepseek", builtin: true }),
			submit: vi.fn(),
			cancel: vi.fn(),
			changed: vi.fn(),
		});
		box.focused = true;
		expect(box.render(80).some((line) => line.includes(CURSOR_MARKER))).toBe(true);
		box.handleInput("https://api.deepseek.com");
		box.handleInput(KEY.enter);
		await vi.waitFor(() => expect(box.render(80).join("\n")).toContain("密钥："));
		expect(box.render(80).some((line) => line.includes(CURSOR_MARKER))).toBe(true);
		box.focused = false;
		expect(box.render(80).some((line) => line.includes(CURSOR_MARKER))).toBe(false);
	});

	it("后端给的厂商名去掉终端控制序列再显示", async () => {
		const box = new AddProviderBox({
			resolve: async () => ({ provider: "代理\x1b]0;改标题\x07\x1b]52;c;aGk=\x07厂\x07商", builtin: true }),
			submit: vi.fn(),
			cancel: vi.fn(),
			changed: vi.fn(),
		});
		box.handleInput("https://api.example.com");
		box.handleInput(KEY.enter);
		await vi.waitFor(() => expect(box.render(80).join("\n")).toContain("密钥："));
		// 输入框那一行带着 pi-tui 自己的标记，只看填好的这一行：整行就是这些字，没有任何控制序列。
		const line = box.render(80).find((row) => row.startsWith("接口地址："));
		expect(line).toBe("接口地址：https://api.example.com（内置厂商 代理厂 商）");
	});

	it("任何时候按 Esc 都关掉添加框，什么都不写；打开期间 Esc 不中止回答；识别期间按 Esc，结果回来也不管", async () => {
		const { terminal, connection } = open(FULL);
		await openAddBox(terminal);
		terminal.type(KEY.esc);
		expect(connection.abort).not.toHaveBeenCalled();
		// 添加框关了：Esc 照常中止。
		terminal.type(KEY.esc);
		expect(connection.abort).toHaveBeenCalledTimes(1);

		// 填密钥时按 Esc。
		connection.resolveProvider.mockResolvedValue({ provider: "deepseek", builtin: true });
		await openAddBox(terminal);
		terminal.type("https://api.deepseek.com");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal)).toContain("（内置厂商 deepseek）"));
		terminal.type("test-key-app-3");
		terminal.type(KEY.esc);

		// 识别期间按 Esc：结果回来以后不显示，也不接着填；交给连接的 signal 被中止，连接也就不改状态栏。
		const pending = Promise.withResolvers<ResultValue["resolveProvider"] | undefined>();
		connection.resolveProvider.mockReturnValueOnce(pending.promise);
		await openAddBox(terminal);
		terminal.type("https://proxy.example.com");
		terminal.type(KEY.enter);
		const signal = connection.resolveProvider.mock.lastCall?.[1];
		expect(signal?.aborted).toBe(false);
		terminal.type(KEY.esc);
		expect(signal?.aborted).toBe(true);
		const mark = terminal.output.length;
		pending.resolve({ provider: "proxy.example.com", builtin: false });
		await pending.promise;
		terminal.type("你好");
		terminal.type(KEY.enter);
		expect(connection.send).toHaveBeenCalledWith("你好");
		expect(screen(terminal, mark)).not.toContain("自定义厂商");
		expect(connection.addProvider).not.toHaveBeenCalled();
		expect(connection.abort).toHaveBeenCalledTimes(1);
	});

	it("没连上时不打开添加框，提示原因", async () => {
		const { terminal, connection } = open(EMPTY);
		terminal.type("/model add");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal)).toContain("没有连上后端，无法添加厂商"));
		expect(screen(terminal)).not.toContain("接口地址：");
		terminal.type("你好");
		terminal.type(KEY.enter);
		expect(connection.send).toHaveBeenCalledWith("你好");
	});

	it("令牌被拒以后也不打开添加框，但不提示没连上：状态栏一直留着被拒的说明", async () => {
		const rejected = "令牌被拒绝：把配置文件里的 token 换成后端数据目录里 token 文件的内容，再重新打开 tga cli";
		const { terminal } = open({ ...EMPTY, status: "rejected", error: rejected });
		// 这条说明比假终端的 80 列宽，折成两行显示；等第一行画出来。
		await vi.waitFor(() => expect(screen(terminal)).toContain("令牌被拒绝：把配置文件里的 token"));
		const mark = terminal.output.length;
		terminal.type("/model add");
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("/model add"));
		terminal.type(KEY.enter);
		// 没连上时这条提示几毫秒内就会画出来（上一条用例）；这里等一会儿，确认没有出现。
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(screen(terminal, mark)).not.toContain("没有连上后端");
		expect(screen(terminal, mark)).not.toContain("接口地址：");
	});

	it("接上读 models.json 的后端：添加内置厂商后 /model 里就有它的模型；文件写错时添加失败，列出问题，文件不变", async () => {
		const file = await startFileServer({ providers: { "my-proxy": proxy("model-a") } });
		const terminal = await openConnected(
			file.server.port,
			file.server.token,
			"已连接 · #1 · 空闲 · my-proxy/model-a",
		);

		await openAddBox(terminal);
		terminal.type("https://api.deepseek.com");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal)).toContain("（内置厂商 deepseek）"), { timeout: 10_000 });
		terminal.type("test-key-app-4");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal)).toContain("已添加厂商 deepseek，用 /model 切换"), {
			timeout: 10_000,
		});
		const saved = JSON.parse(await readFile(file.modelsPath, "utf8"));
		expect(saved.providers.deepseek).toEqual({ apiKey: "test-key-app-4" });
		// 状态栏的模型没变：不自动换。
		expect(screen(terminal)).not.toContain("空闲 · deepseek/");

		let mark = terminal.output.length;
		terminal.type("/model");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("deepseek/deepseek-flash"), { timeout: 10_000 });
		terminal.type(KEY.esc);

		const broken = { providers: { "my-proxy": { ...proxy("model-a"), api: "anthropic-messages" } } };
		await file.writeModels(broken);
		const before = await readFile(file.modelsPath, "utf8");
		await openAddBox(terminal);
		terminal.type("https://proxy2.example.com/v1");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal)).toContain("（自定义厂商 proxy2.example.com）"), {
			timeout: 10_000,
		});
		terminal.type("test-key-app-5");
		terminal.type(KEY.enter);
		mark = terminal.output.length;
		terminal.type("m9");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("/providers/my-proxy/api：取值不对"), {
			timeout: 10_000,
		});
		expect(screen(terminal, mark)).toContain("添加厂商失败：models.json 有问题，先改好再添加：");
		expect(await readFile(file.modelsPath, "utf8")).toBe(before);
	});
});

describe("用量（/usage）", () => {
	/** FULL 加上当前对话的用量账本。 */
	const withUsage: ConnectionState = {
		...FULL,
		view: {
			...(FULL.view as TranscriptView),
			docs: {
				...FULL.view?.docs,
				"pi.usage": { models: { "faux/faux-1": usage(300_000, 35_000, 900_000, 0, 0.137) }, tools: {} },
			},
		},
	};

	it("状态栏接上当前对话的用量；/usage 在输入框的位置打开只读面板：本对话来自视图，合计来自后端", async () => {
		const { terminal, connection } = open(withUsage);
		await vi.waitFor(() => expect(screen(terminal)).toContain("faux/faux-1 · 1.2M token · 约 $0.137"));
		connection.usage.mockResolvedValue({
			models: { "faux/faux-1": usage(2_380_000, 210_000, 6_120_000, 0, 1.003) },
			tools: {},
		});
		const mark = terminal.output.length;
		terminal.type("/usage");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("所有对话合计"));
		const text = screen(terminal, mark);
		const parts = [
			"本对话 #1",
			"输入 1.2M（缓存命中 75%）",
			"约 $0.137",
			"所有对话合计",
			"输入 8.5M（缓存命中 72%）",
			"约 $1.003",
			"费用按 pi-ai 内置的价格表估算，和厂商的账单可能对不上。Esc 关闭",
		].map((part) => text.indexOf(part));
		expect(parts.every((position) => position >= 0)).toBe(true);
		expect(parts).toEqual([...parts].sort((a, b) => a - b));
		expect(connection.usage).toHaveBeenCalledTimes(1);
	});

	it("面板打开时 Esc 只关面板，不中止回答；关了以后输入框回来；读取失败时不打开", async () => {
		const { terminal, connection } = open(withUsage);
		terminal.type("/usage");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal)).toContain("所有对话合计"));
		terminal.type(KEY.esc);
		expect(connection.abort).not.toHaveBeenCalled();
		terminal.type("你好");
		terminal.type(KEY.enter);
		expect(connection.send).toHaveBeenCalledWith("你好");

		// 读取失败时原因由连接显示在状态栏，界面不打开面板，Esc 照常中止。
		connection.usage.mockResolvedValue(undefined);
		terminal.type("/usage");
		terminal.type(KEY.enter);
		await connection.usage.mock.results.at(-1)?.value;
		terminal.type(KEY.esc);
		expect(connection.abort).toHaveBeenCalledTimes(1);
	});

	it("/usage 带参数时提示用法，不读取用量", async () => {
		const { terminal, connection } = open(EMPTY);
		terminal.type("/usage 今天");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal)).toContain("用法：/usage（不带参数）"));
		expect(connection.usage).not.toHaveBeenCalled();
		expect(connection.send).not.toHaveBeenCalled();
	});
});

describe("重载 MCP 服务（/mcp）", () => {
	it("只向后端发一次请求，状态和未生效的警告一起显示，关闭面板不影响回答", async () => {
		const { terminal, connection } = open(FULL);
		connection.mcp.mockResolvedValue({
			items: [{ name: "weather", type: "http", connected: true, tools: 1, problems: ["未找到工具 typo"] }],
			problems: ["配置格式不对"],
		});
		terminal.type("/mcp");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal)).toContain("原有权限仍在"));
		expect(screen(terminal)).toMatch(/weather +HTTP +已连接 +1/);
		expect(screen(terminal)).toContain("未找到工具 typo");
		expect(connection.mcp).toHaveBeenCalledTimes(1);
		expect(connection.send).not.toHaveBeenCalled();
		terminal.type(KEY.esc);
		expect(connection.abort).not.toHaveBeenCalled();
	});

	it("等待期间能关掉面板继续聊天，旧请求的结果不会重新打开面板", async () => {
		const { terminal, connection } = open(EMPTY);
		const pending = Promise.withResolvers<ResultValue["mcp"]>();
		connection.mcp.mockReturnValueOnce(pending.promise);
		terminal.type("/mcp");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal)).toContain("关闭面板不会中止后端重载"));
		terminal.type(KEY.esc);
		terminal.type("第一条");
		terminal.type(KEY.enter);
		pending.resolve({ items: [] });
		await pending.promise;
		terminal.type("第二条");
		terminal.type(KEY.enter);
		expect(connection.send.mock.calls).toEqual([["第一条"], ["第二条"]]);
	});
});

describe("后台的活（/tasks）", () => {
	it("/tasks 在输入框的位置打开只读面板：按对话分组，组头写编号和标题；Esc 只关面板，不中止回答", async () => {
		const { terminal, connection } = open(FULL);
		const now = Date.now();
		connection.tasks.mockResolvedValue({
			now,
			groups: [
				{
					conversationId: 41,
					title: "帮我比较一下三家公司的车险",
					tasks: [
						{
							kind: "command",
							id: "b5300",
							startedAt: now - 12 * 60_000,
							timeoutSeconds: 1800,
							command: "python train.py --epochs 50",
						},
						{ kind: "subagent", id: "a5400", since: now - 3 * 60_000, message: "查三家公司的车险报价" },
					],
				},
				{ conversationId: 12, title: "", tasks: [] },
			],
		});
		const mark = terminal.output.length;
		terminal.type("/tasks");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("#12 （还没有消息）"));
		const text = screen(terminal, mark);
		const parts = [
			"#41 帮我比较一下三家公司的车险",
			"后台命令 b5300",
			"跑了 12 分（最多 30 分）",
			"python train.py --epochs 50",
			"子 agent a5400",
			"做了 3 分",
			"#12 （还没有消息）",
			"Esc 关闭",
		].map((part) => text.indexOf(part));
		expect(parts.every((position) => position >= 0)).toBe(true);
		expect(parts).toEqual([...parts].sort((a, b) => a - b));

		terminal.type(KEY.esc);
		expect(connection.abort).not.toHaveBeenCalled();
		terminal.type("你好");
		terminal.type(KEY.enter);
		expect(connection.send).toHaveBeenCalledWith("你好");
	});

	it("一样都没有时面板里只有一行说明；读取失败时不打开；带参数时提示用法", async () => {
		const { terminal, connection } = open(EMPTY);
		terminal.type("/tasks");
		terminal.type(KEY.enter);
		await vi.waitFor(() =>
			expect(screen(terminal)).toContain("现在没有在等的定时任务、在跑的后台命令和在干活的子 agent。"),
		);
		terminal.type(KEY.enter);

		connection.tasks.mockResolvedValue(undefined);
		terminal.type("/tasks");
		terminal.type(KEY.enter);
		await connection.tasks.mock.results.at(-1)?.value;
		terminal.type(KEY.esc);
		expect(connection.abort).toHaveBeenCalledTimes(1);

		terminal.type("/tasks 全部");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal)).toContain("用法：/tasks（不带参数）"));
		expect(connection.tasks).toHaveBeenCalledTimes(2);
		expect(connection.send).not.toHaveBeenCalled();
	});

	it("执行过的 /usage、/tasks 进输入框历史，↑ 翻出来回车再执行一次", async () => {
		const { terminal, connection } = open(EMPTY);
		/** 依次按下 keys，等输入框里出现 command，回车执行，等面板显示出 text，再按 Esc 关掉。 */
		const run = async (keys: readonly string[], command: string, text: string) => {
			let mark = terminal.output.length;
			for (const key of keys) terminal.type(key);
			await vi.waitFor(() => expect(screen(terminal, mark)).toContain(command));
			mark = terminal.output.length;
			terminal.type(KEY.enter);
			await vi.waitFor(() => expect(screen(terminal, mark)).toContain(text));
			terminal.type(KEY.esc);
		};
		await run(["/usage"], "/usage", "所有对话合计");
		await run(["/tasks"], "/tasks", "现在没有在等的定时任务");
		// ↑ 翻出上一条命令（/tasks），回车再执行一次；再往上是 /usage。
		await run([KEY.up], "/tasks", "现在没有在等的定时任务");
		expect(connection.tasks).toHaveBeenCalledTimes(2);
		await run([KEY.up, KEY.up], "/usage", "所有对话合计");
		expect(connection.usage).toHaveBeenCalledTimes(2);
		expect(connection.abort).not.toHaveBeenCalled();
		expect(connection.send).not.toHaveBeenCalled();
	});

	it("读取还没回来时又打开了别的面板：读回来以后不换掉它", async () => {
		const { terminal, connection } = open(EMPTY);
		/** 等一会儿，让迟到的回应和随后的重画都做完。 */
		const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

		// /tasks 的回应先压着，这期间打开 /usage 的面板。
		let releaseTasks: (value: ResultValue["tasks"]) => void = () => {};
		connection.tasks.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					releaseTasks = resolve;
				}),
		);
		terminal.type("/tasks");
		terminal.type(KEY.enter);
		terminal.type("/usage");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal)).toContain("所有对话合计"));
		let mark = terminal.output.length;
		releaseTasks({ now: 0, groups: [] });
		await settle();
		expect(screen(terminal, mark)).not.toContain("现在没有在等的定时任务");
		terminal.type(KEY.esc);

		// 反过来：/usage 的回应压着，这期间打开 /tasks 的面板。
		let releaseUsage: (value: ResultValue["usage"]) => void = () => {};
		connection.usage.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					releaseUsage = resolve;
				}),
		);
		terminal.type("/usage");
		terminal.type(KEY.enter);
		mark = terminal.output.length;
		terminal.type("/tasks");
		terminal.type(KEY.enter);
		await vi.waitFor(() => expect(screen(terminal, mark)).toContain("现在没有在等的定时任务"));
		mark = terminal.output.length;
		releaseUsage({ models: {}, tools: {} });
		await settle();
		expect(screen(terminal, mark)).not.toContain("所有对话合计");
		expect(connection.abort).not.toHaveBeenCalled();
	});
});
