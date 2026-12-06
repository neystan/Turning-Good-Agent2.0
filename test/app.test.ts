import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationRecord, EntryRecord, TranscriptView } from "@earendil-works/pi-durable";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { type Connection, type ConnectionState, openConnection } from "../src/cli/connection.ts";
import { type App, startApp } from "../src/cli/ui/app.ts";
import { FakeTerminal } from "./fixtures/fake-terminal.ts";
import { startTestServer } from "./fixtures/test-server.ts";

const EMPTY: ConnectionState = {
	status: "connecting",
	conversationId: 1,
	view: undefined,
	pending: [],
	error: undefined,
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
};

/** 假连接：记下界面发出的请求。消息默认都能加进待发列表。 */
function fakeConnection(state: ConnectionState) {
	return {
		state,
		send: vi.fn((_text: string) => true),
		abort: vi.fn(async () => {}),
		list: vi.fn(async () => []),
		create: vi.fn(async () => {}),
		switchTo: vi.fn(async (_conversationId: number) => {}),
		close: vi.fn(async () => {}),
	} satisfies Connection;
}

/** 在假终端上打开界面，测试结束时停止。 */
function open(state: ConnectionState) {
	const terminal = new FakeTerminal();
	const connection = fakeConnection(state);
	const app = startApp(terminal, connection);
	onTestFinished(() => app.stop());
	return { terminal, connection, app };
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
			"已连接 · 回答中 · 排队 1 · faux/faux-1",
			"─",
		].map((part) => text.indexOf(part));
		expect(positions.every((position) => position >= 0)).toBe(true);
		expect(positions).toEqual([...positions].sort((a, b) => a - b));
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
		const { server, faux } = await startTestServer();
		faux.setResponses([fauxAssistantMessage("你好，我在")]);
		const terminal = new FakeTerminal();
		// 和 tga cli 一样连接：连接的状态变化交给界面。
		let app: App | undefined;
		const connection = openConnection({
			url: `ws://127.0.0.1:${server.port}`,
			token: server.token,
			conversationId: 1,
			onChange: (state) => app?.update(state),
		});
		app = startApp(terminal, connection);
		onTestFinished(async () => {
			await app?.stop();
			await connection.close();
		});
		const screen = () => stripTerminalSequences(terminal.output);
		await vi.waitFor(() => expect(screen()).toContain("已连接 · 空闲 · faux/faux-1"), { timeout: 10_000 });

		terminal.type("你好");
		terminal.type("\r");
		await vi.waitFor(() => expect(screen()).toContain("你好，我在"), { timeout: 10_000 });
		expect(screen()).toContain("› 你好");
	});
});
