// 子 agent（阶段文档 B-7 的 6.4–6.8）经过后端的测试：主对话和子对话共用一个假模型，按最后一条消息的内容决定怎么回答；
// 子 agent 的时限、模型请求的重试用假时钟拨（B-6 的做法），别的都是真的 Harness、tga.db 和本机模式的执行环境。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	type AssistantMessage,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type Message,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { type Conversation, type ConversationId, LiveDoc, type UsageState } from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import { listConversations } from "../src/server/conversations.ts";
import { SUBAGENT_NOTICE } from "../src/server/header-line.ts";
import { latestEntries } from "../src/server/memory/history.ts";
import { RELAY_KIND } from "../src/server/relay.ts";
import { SubagentDoc } from "../src/server/subagent/child.ts";
import { subagentInstructions } from "../src/server/subagent/text.ts";
import { FakeClock } from "./fixtures/fake-clock.ts";
import { ask, calls, entries, newConversation, results, start, tempDataDir } from "./fixtures/memory-server.ts";
import { connect } from "./fixtures/test-client.ts";
import { answers, messageText } from "./fixtures/view.ts";

const ctx = BACKGROUND_CONTEXT;
const linux = process.platform === "linux";
/** 2026-12-12 14:05（上海时间）。 */
const T0 = Date.parse("2026-12-12T14:05:00+08:00");

/** 假模型收到的一次请求：最后一条非系统消息的角色和文字，以及这次请求生效的系统提示片段。 */
type Request = { readonly role: string; readonly text: string; readonly sections: Record<string, string> };

/** 一次请求里生效的片段：按系统消息依次叠加，null 是撤掉。 */
function sectionsOf(messages: readonly Message[]): Record<string, string> {
	const sections: Record<string, string> = {};
	for (const message of messages) {
		if (message.role !== "system") continue;
		for (const [key, value] of Object.entries(message.sections ?? {})) {
			if (value === null || value === undefined) delete sections[key];
			else sections[key] = value;
		}
	}
	return sections;
}

/** 测试里的假模型：记下每次请求，按最后一条消息里的指令回答（主对话和子对话都走这里）。 */
class Router {
	readonly requests: Request[] = [];
	/** 被"等:"挂住的回答：被中止时自己放开。 */
	holding = 0;
	/** 为真时，子 agent 在后端重启以后收到"工具被打断"的结果，就挂住等别人停下它（跨过截止时间的重启用）。 */
	holdAfterInterrupt = false;

	/** 交给 faux.setResponses() 的一串回答。 */
	responses() {
		return Array.from(
			{ length: 400 },
			() => (context: { messages: readonly Message[] }, options?: SimpleStreamOptions) =>
				this.answer(context, options),
		);
	}

	/** 挂住一次回答，直到请求被中止（停下子 agent、到了截止时间、后端关闭）。 */
	hold(options: SimpleStreamOptions | undefined): Promise<AssistantMessage> {
		this.holding++;
		return new Promise((resolve) => {
			const done = () => {
				this.holding--;
				resolve(fauxAssistantMessage("被停下了"));
			};
			if (options?.signal?.aborted) done();
			else options?.signal?.addEventListener("abort", done, { once: true });
		});
	}

	/**
	 * 按最后一条非系统消息回答：工具结果原样复述；后端送来的子 agent 消息回"收到"；其余按指令：
	 * 派:<任务>、派限时:<秒>:<任务>、派后睡:<秒>:<任务>（同一步里派完再前台 sleep）、发:<编号>:<话>、停:<编号>、
	 * 问:<词>（答:<词>）、慢:<秒>（先说一句再 sleep）、睡:<秒>（什么都不说就 sleep）、等:（挂住）、错:（模型出错）、
	 * 长:<字数>、环境:（看执行环境、写文件）、后台:（在子对话里试后台命令）。
	 */
	answer(context: { messages: readonly Message[] }, options?: SimpleStreamOptions) {
		const last = context.messages.findLast((message) => message.role !== "system");
		const text = last === undefined ? "" : messageText(last);
		this.requests.push({ role: last?.role ?? "", text, sections: sectionsOf(context.messages) });
		if (last?.role === "toolResult") {
			if (this.holdAfterInterrupt && text.includes("was interrupted")) return this.hold(options);
			return fauxAssistantMessage(`工具结果：${text}`);
		}
		if (text.includes("［子 agent")) return fauxAssistantMessage("收到子 agent 的消息");
		// 调用:<JSON>：照原样用这些参数调用 subagent（测缺参数这类）。
		const raw = /调用:(\{.*\})/u.exec(text);
		if (raw !== null) return calls(["subagent", JSON.parse(raw[1]!)]);
		let match = /派多个:(\d+)/u.exec(text);
		if (match !== null) {
			const spawns = Array.from(
				{ length: Number(match[1]) },
				(_, index): [string, { action: string; task: string }] => [
					"subagent",
					{ action: "spawn", task: `等:${index}${"很长的任务说明".repeat(5)}` },
				],
			);
			return calls(...spawns);
		}
		match = /派限时:(\d+):(.+)/u.exec(text);
		if (match !== null) return calls(["subagent", { action: "spawn", task: match[2]!, timeout: Number(match[1]) }]);
		match = /派后睡:(\d+):(.+)/u.exec(text);
		if (match !== null) {
			return calls(["subagent", { action: "spawn", task: match[2]! }], ["bash", { command: `sleep ${match[1]}` }]);
		}
		match = /派:(.+)/u.exec(text);
		if (match !== null) return calls(["subagent", { action: "spawn", task: match[1]! }]);
		match = /发:(\w+):(.+)/u.exec(text);
		if (match !== null) return calls(["subagent", { action: "send", id: match[1]!, message: match[2]! }]);
		match = /停:(\w+)/u.exec(text);
		if (match !== null) return calls(["subagent", { action: "stop", id: match[1]! }]);
		match = /问:(\S+)/u.exec(text);
		if (match !== null) return fauxAssistantMessage(`答:${match[1]}`);
		match = /慢:(\d+)/u.exec(text);
		if (match !== null) {
			return fauxAssistantMessage([fauxText("我先查一下"), fauxToolCall("bash", { command: `sleep ${match[1]}` })], {
				stopReason: "toolUse",
			});
		}
		match = /睡:(\d+)/u.exec(text);
		if (match !== null) return calls(["bash", { command: `sleep ${match[1]}` }]);
		if (text.includes("等:")) return this.hold(options);
		if (text.includes("错:")) return fauxAssistantMessage([], { stopReason: "error", errorMessage: "假模型出错" });
		match = /长:(\d+)/u.exec(text);
		if (match !== null) return fauxAssistantMessage("字".repeat(Number(match[1])));
		if (text.includes("环境:")) {
			return calls(
				["bash", { command: "echo $AGENT_BROWSER_SESSION; pwd" }],
				["write", { path: "out.txt", content: "子 agent 写的" }],
			);
		}
		if (text.includes("后台:")) {
			return calls(["bash", { command: "echo bg", run_in_background: true, timeout: 3600 }]);
		}
		return fauxAssistantMessage("没有指令");
	}
}

/** 在临时数据目录上用假时钟启动后端，新建一个主对话。 */
async function setup() {
	const dataDir = await tempDataDir();
	const clock = new FakeClock(T0);
	const router = new Router();
	const started = await start(dataDir, {}, undefined, clock.options);
	started.faux.setResponses(router.responses());
	const main = await newConversation(started.server);
	return { ...started, dataDir, clock, router, main };
}

/** 一个用户消息条目或回答条目的文字。 */
function textOf(entry: { model?: readonly { content?: unknown }[] }): string {
	const message = entry.model?.[0];
	return message === undefined ? "" : messageText(message as { content: unknown });
}

/** 对话里后端送来的子 agent 消息，按顺序。 */
async function reports(conversation: Conversation): Promise<string[]> {
	return (await entries(conversation))
		.filter((entry) => entry.kind === "pi.user")
		.map(textOf)
		.filter((text) => text.startsWith("［子 agent a"));
}

/** 等到对话里有 count 条子 agent 消息。 */
function waitForReports(conversation: Conversation, count = 1, timeout = 20_000): Promise<string[]> {
	return vi.waitFor(
		async () => {
			const found = await reports(conversation);
			expect(found.length).toBeGreaterThanOrEqual(count);
			return found;
		},
		{ timeout, interval: 50 },
	);
}

/** 等到对话空闲、最后一条回答是 text。 */
function waitForAnswer(conversation: Conversation, text: string): Promise<void> {
	return vi.waitFor(
		async () => {
			const found = (await entries(conversation)).filter((entry) => entry.kind === "pi.assistant").map(textOf);
			expect(found.at(-1)).toBe(text);
			await conversation.waitForIdle(ctx);
		},
		{ timeout: 20_000, interval: 50 },
	);
}

/** 最后一次调用 subagent 的结果；带出子对话的编号。 */
async function lastResult(conversation: Conversation) {
	const result = (await results(conversation)).filter((item) => item.toolName === "subagent").at(-1);
	if (result === undefined) throw new Error("没有 subagent 的结果");
	return { ...result, childId: Number(result.details?.conversationId) as ConversationId };
}

/** 等到子对话的模型调用了工具（工具正在执行）。 */
function waitForToolCall(child: Conversation): Promise<void> {
	return vi.waitFor(
		async () => {
			const called = (await entries(child)).some(
				(entry) =>
					entry.kind === "pi.assistant" && JSON.stringify(entry.model?.[0] ?? {}).includes('"type":"toolCall"'),
			);
			expect(called).toBe(true);
		},
		{ timeout: 20_000, interval: 50 },
	);
}

/** 路径在片段 environment 里的写法：Windows 上是正斜杠。 */
function shown(path: string): string {
	return process.platform === "win32" ? path.replaceAll("\\", "/") : path;
}

describe("子 agent：派、送回、子对话", () => {
	it("派了马上返回编号；回答送回主对话，开头那行和正文都对；主对话接着回答", async () => {
		const { server, main } = await setup();
		await ask(main, "派:问:车险");
		const result = await lastResult(main);
		const id = `a${result.childId}`;
		expect(result.isError).toBe(false);
		expect(result.text).toBe(`派出了子 agent ${id}，最多做 30 分；做完会收到一条以［子 agent ${id} …］开头的消息。`);
		expect(result.details).toEqual({ action: "spawn", id, conversationId: result.childId });

		const [report] = await waitForReports(main);
		expect(report).toBe(`［子 agent ${id} 回答了：问:车险］\n${SUBAGENT_NOTICE}\n答:车险`);
		await waitForAnswer(main, "收到子 agent 的消息");
		// 子对话归主对话的锚任务；锚任务和送信任务都结束了。
		const record = await server.harness.commit((tx) => tx.conversation(result.childId), ctx);
		expect(record?.owner?.conversationId).toBe(main.id);
		const tasks = await server.harness.commit(
			async (tx) => (await tx.scanTasks({ conversationId: main.id }, 50)).items,
			ctx,
		);
		const kinds = tasks.map((task) => [task.kind, task.state.status, task.background]);
		expect(kinds).toEqual(
			expect.arrayContaining([
				["tga.subagent-anchor", "terminal", true],
				[RELAY_KIND, "terminal", true],
			]),
		);
		expect(await server.harness.snapshot(SubagentDoc, result.childId, ctx)).toEqual({ parent: main.id });
	}, 30_000);

	it("子对话：去掉 note、edit_tga_md、schedule、subagent；带子 agent 的说明和运行环境；任务消息附上相关的全局笔记", async () => {
		const { server, main, router, dataDir, clock } = await setup();
		await server.memory.addNote("global", "车险报价要比较三家公司", "n1", {
			conversationId: main.id,
			time: clock.now,
		});
		await ask(main, "派:问:车险报价");
		const { childId } = await lastResult(main);
		await waitForReports(main);
		const child = await server.harness.conversation(childId, ctx);
		if (child === undefined) throw new Error("子对话不存在");
		const names = (await child.agent(ctx)).tools.map((tool) => tool.name);
		for (const name of ["note", "edit_tga_md", "schedule", "subagent"]) expect(names).not.toContain(name);
		expect(names).toEqual(expect.arrayContaining(["read", "write", "edit", "bash", "web_search", "recall"]));
		// 主对话的工具不受影响。
		expect((await main.agent(ctx)).tools.map((tool) => tool.name)).toEqual(
			expect.arrayContaining(["note", "edit_tga_md", "schedule", "subagent"]),
		);

		// 主对话的"派:问:车险报价"也含这几个字，要排除。
		const request = router.requests.find(
			(item) => item.role === "user" && item.text.includes("问:车险报价") && !item.text.includes("派:"),
		);
		if (request === undefined) throw new Error("子对话没有请求模型");
		// pi-durable 把说明包成 <instructions> 片段，放在系统提示的最后。
		expect(request.sections.instructions).toBe(
			`<instructions>\n${subagentInstructions(`a${childId}`, 10)}\n</instructions>`,
		);
		expect(Object.keys(request.sections)).toEqual(
			expect.arrayContaining(["memory", "environment", "skills", "instructions"]),
		);
		const mainWorkspace = join(dataDir, "workspace", String(main.id));
		const skills = shown(join(dataDir, "workspace", "skills"));
		expect(request.sections.environment).toContain(`工作文件夹：${shown(join(mainWorkspace, `a${childId}`))}。`);
		expect(request.sections.environment).toContain(`上一级 ${shown(mainWorkspace)} 是主 agent 的工作文件夹。`);
		expect(request.sections.environment).toContain(`除了主 agent 的工作文件夹和 ${skills}（skill 都在这里）`);
		expect(request.sections.environment).not.toContain("先问用户");
		// 子 agent 也有 skill 的目录，路径和主对话的一样。
		expect(request.sections.skills).toContain(`skill 是针对某类任务的操作手册。${skills}/ 下每个文件夹是一个 skill`);
		expect(request.text).toContain("车险报价要比较三家公司");
	}, 30_000);

	it("子 agent 的工具在主对话的文件夹里的 a<编号>/ 执行，浏览器的会话名按自己的编号", async () => {
		const { server, main, dataDir } = await setup();
		await ask(main, "派:环境:");
		const { childId } = await lastResult(main);
		const [report] = await waitForReports(main);
		const folder = join(dataDir, "workspace", String(main.id), `a${childId}`);
		expect(readFileSync(join(folder, "out.txt"), "utf8")).toBe("子 agent 写的");
		expect(existsSync(join(dataDir, "workspace", String(main.id), "out.txt"))).toBe(false);
		expect(report).toContain("回答了：环境:］");
		const child = await server.harness.conversation(childId, ctx);
		if (child === undefined) throw new Error("子对话不存在");
		const [bash] = await results(child);
		expect(bash?.text).toContain(`tga-${childId}\n`);
		expect(bash?.text.trim().endsWith(`/workspace/${main.id}/a${childId}`)).toBe(true);
	}, 30_000);

	it("接着发：子 agent 记得前面的内容；编号也收不带 a 的；发给别的对话派出的子 agent 出错", async () => {
		const { server, main } = await setup();
		await ask(main, "派:问:一");
		const { childId } = await lastResult(main);
		await waitForReports(main, 1);
		await waitForAnswer(main, "收到子 agent 的消息");
		await ask(main, `发:a${childId}:问:二`);
		const sent = await lastResult(main);
		expect(sent.text).toBe(`发给了子 agent a${childId}，回答会作为消息送回来。`);
		expect(sent.details).toEqual({ action: "send", id: `a${childId}`, conversationId: childId });
		await waitForReports(main, 2);
		await waitForAnswer(main, "收到子 agent 的消息");
		await ask(main, `发:${childId}:问:三`);
		const all = await waitForReports(main, 3);
		expect(all).toEqual([
			`［子 agent a${childId} 回答了：问:一］\n${SUBAGENT_NOTICE}\n答:一`,
			`［子 agent a${childId} 回答了：问:二］\n${SUBAGENT_NOTICE}\n答:二`,
			`［子 agent a${childId} 回答了：问:三］\n${SUBAGENT_NOTICE}\n答:三`,
		]);
		const child = await server.harness.conversation(childId, ctx);
		if (child === undefined) throw new Error("子对话不存在");
		const asked = (await entries(child)).filter((entry) => entry.kind === "pi.user").map(textOf);
		expect(asked).toEqual(["问:一", "问:二", "问:三"]);

		const other = await newConversation(server);
		await ask(other, `发:a${childId}:问:四`);
		const refused = await lastResult(other);
		expect(refused.isError).toBe(true);
		expect(refused.text).toContain(`找不到这个对话派出的子 agent a${childId}`);
		await ask(main, "发:a999999:问:五");
		expect((await lastResult(main)).text).toContain("找不到这个对话派出的子 agent a999999");
		await ask(main, "停:abc");
		expect((await lastResult(main)).text).toContain("找不到这个对话派出的子 agent abc");
	}, 30_000);

	it("停：正在做的停下，不送回消息；没在做事时说没在做事", async () => {
		const { server, main } = await setup();
		await ask(main, "派:慢:20");
		const { childId } = await lastResult(main);
		const child = await server.harness.conversation(childId, ctx);
		if (child === undefined) throw new Error("子对话不存在");
		await waitForToolCall(child);
		await ask(main, `停:a${childId}`);
		const stopped = await lastResult(main);
		expect(stopped.text).toBe(`停了子 agent a${childId}。`);
		expect(stopped.details).toEqual({ action: "stop", id: `a${childId}`, conversationId: childId, stopped: true });
		// 送信任务以 completed 结束，什么都不送。
		await vi.waitFor(async () => {
			const relays = await server.harness.commit(
				async (tx) => (await tx.scanTasks({ conversationId: main.id, kind: RELAY_KIND }, 10)).items,
				ctx,
			);
			expect(relays.map((task) => task.state.status)).toEqual(["terminal"]);
		});
		expect((await server.harness.snapshot(LiveDoc, childId, ctx))?.run).toBeUndefined();
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(await reports(main)).toEqual([]);
		await ask(main, `停:a${childId}`);
		const idle = await lastResult(main);
		expect(idle.text).toBe(`子 agent a${childId} 现在没在做事。`);
		expect(idle.details).toMatchObject({ stopped: false });
	}, 30_000);

	it("按 Esc 停主对话，子 agent 照样做完，回答照样送回", async () => {
		const { server, main } = await setup();
		await ask(main, "派:慢:2");
		const { childId } = await lastResult(main);
		const child = await server.harness.conversation(childId, ctx);
		if (child === undefined) throw new Error("子对话不存在");
		await waitForToolCall(child);
		await main.abort(ctx);
		const [report] = await waitForReports(main);
		expect(report).toMatch(
			new RegExp(`^［子 agent a${childId} 回答了：慢:2］\\n${SUBAGENT_NOTICE}\\n工具结果：`, "u"),
		);
	}, 30_000);

	it("主对话正忙时：回答在当前这一步做完以后并进这一轮，模型在同一轮里接着回答，不另开一轮", async () => {
		const { main } = await setup();
		// 同一步里派一个马上能答完的子 agent，再前台 sleep 4 秒：回答在 sleep 的时候送到。
		await ask(main, "派后睡:4:问:快");
		const kinds = (await entries(main)).filter((entry) => entry.kind !== "pi.system");
		expect(kinds.map((entry) => entry.kind)).toEqual([
			"pi.user",
			"pi.assistant",
			"pi.tool-result",
			"pi.tool-result",
			"pi.user",
			"pi.assistant",
		]);
		expect(textOf(kinds[4]!)).toMatch(
			new RegExp(`^［子 agent a\\d+ 回答了：问:快］\\n${SUBAGENT_NOTICE}\\n答:快$`, "u"),
		);
		expect(textOf(kinds[5]!)).toBe("收到子 agent 的消息");
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect((await entries(main)).filter((entry) => entry.kind === "pi.assistant")).toHaveLength(2);
	}, 30_000);
});

describe("子 agent：上限、时限、出错、截断、去重", () => {
	it("同一个对话第 11 个出错并列出在干活的；别的对话不受影响；发给在干活的照样能发", async () => {
		const { server, main, router } = await setup();
		// 主对话一轮里派满 10 个（都挂着不回答），下一轮再派第 11 个。
		await ask(main, "派多个:10");
		await vi.waitFor(() => expect(router.holding).toBe(10), { timeout: 20_000 });
		await ask(main, "派:问:多一个");
		const refused = await lastResult(main);
		expect(refused.isError).toBe(true);
		// 工具抛出的错误由 pi-durable 写成 <harness> 诊断块，说明在块里。
		const lines = refused.text.split("\n");
		const header = "这个对话同时在干活的子 agent 最多 10 个，现在已经有 10 个：";
		expect(lines.some((line) => line.endsWith(header))).toBe(true);
		// 每个写手上那条消息的开头：30 个字，后面加"…"。
		expect(
			lines.filter((line) => /^- a\d+（做了 不到 1 秒）等:\d(很长的任务说明){3}很长的任务说…$/u.test(line)),
		).toHaveLength(10);
		expect(lines).toContain("等其中一个做完，或者用 stop 停掉不用的，再派新的。");

		const other = await newConversation(server);
		await ask(other, "派:问:别的对话");
		expect((await lastResult(other)).isError).toBe(false);
		const first = (await results(main)).find((item) => item.toolName === "subagent" && !item.isError);
		await ask(main, `发:${String(first?.details?.id)}:问:追问`);
		expect((await lastResult(main)).isError).toBe(false);
	}, 40_000);

	it("缺参数、超时不是正数时出错并说明写法；超时超过 7200 秒按 7200 秒；任务去掉首尾空白再送进子对话", async () => {
		const { server, main } = await setup();
		/** 照原样用这些参数调用 subagent，返回结果。 */
		const call = async (args: Record<string, unknown>) => {
			await ask(main, `调用:${JSON.stringify(args)}`);
			return lastResult(main);
		};
		const wrong: [Record<string, unknown>, string][] = [
			[{ action: "spawn" }, "派（spawn）要给 task"],
			[{ action: "spawn", task: " \n " }, "派（spawn）要给 task"],
			[{ action: "send", id: "a1" }, "发（send）要给 id 和 message"],
			[{ action: "send", message: "问:x" }, "发（send）要给 id 和 message"],
			[{ action: "stop" }, "停（stop）要给 id"],
			[{ action: "spawn", task: "问:x", timeout: -5 }, "timeout 要是正数（秒）"],
			[{ action: "spawn", task: "问:x", timeout: 0 }, "timeout 要是正数（秒）"],
		];
		for (const [args, message] of wrong) {
			const result = await call(args);
			expect(result.isError).toBe(true);
			expect(result.text).toContain(message);
		}
		const long = await call({ action: "spawn", task: "\n  问:修剪  \n", timeout: 99_999 });
		expect(long.text).toContain("最多做 2 小时；");
		const [report] = await waitForReports(main);
		expect(report).toBe(`［子 agent a${long.childId} 回答了：问:修剪］\n${SUBAGENT_NOTICE}\n答:修剪`);
		const child = await server.harness.conversation(long.childId, ctx);
		if (child === undefined) throw new Error("子对话不存在");
		expect((await entries(child)).filter((entry) => entry.kind === "pi.user").map(textOf)).toEqual(["问:修剪"]);
	}, 30_000);

	it("到了截止时间：子 agent 被停下，送回超时被停了和最后说的话；拨到截止前还在等", async () => {
		const { server, main, clock } = await setup();
		await ask(main, "派限时:60:慢:20");
		const result = await lastResult(main);
		expect(result.text).toContain("最多做 1 分；");
		const child = await server.harness.conversation(result.childId, ctx);
		if (child === undefined) throw new Error("子对话不存在");
		await waitForToolCall(child);
		await clock.advanceTo(T0 + 59_000);
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(await reports(main)).toEqual([]);
		await clock.advanceTo(T0 + 61_000);
		const [report] = await waitForReports(main);
		expect(report).toBe(
			`［子 agent a${result.childId} 超时被停了：做满了 1 分，没做完］\n${SUBAGENT_NOTICE}\n最后说到：我先查一下`,
		);
		expect((await server.harness.snapshot(LiveDoc, result.childId, ctx))?.run).toBeUndefined();
	}, 30_000);

	it("到了截止时间、这条消息以后什么都没说：不写最后说到，不拿前面的回答充数", async () => {
		const { server, main, clock } = await setup();
		await ask(main, "派:问:一");
		const { childId } = await lastResult(main);
		await waitForReports(main, 1);
		await waitForAnswer(main, "收到子 agent 的消息");
		const child = await server.harness.conversation(childId, ctx);
		if (child === undefined) throw new Error("子对话不存在");
		// 接着发一条限时 60 秒的：子 agent 什么都不说就 sleep。
		await ask(main, `调用:${JSON.stringify({ action: "send", id: `a${childId}`, message: "睡:20", timeout: 60 })}`);
		expect((await lastResult(main)).isError).toBe(false);
		await waitForToolCall(child);
		await clock.advanceTo(clock.now + 61_000);
		const all = await waitForReports(main, 2);
		expect(all[1]).toBe(`［子 agent a${childId} 超时被停了：做满了 1 分，没做完］`);
	}, 30_000);

	it("模型请求出错（重试用完）：送回出错了和原因", async () => {
		const { main, clock } = await setup();
		await ask(main, "派:错:");
		const { childId } = await lastResult(main);
		// 默认重试 3 次，间隔从 2 秒起翻倍，按 Harness 的时钟等：拨假时钟让重试走完。
		const [report] = await vi.waitFor(
			async () => {
				await clock.advanceTo(clock.now + 20_000);
				const found = await reports(main);
				expect(found.length).toBe(1);
				return found;
			},
			{ timeout: 20_000, interval: 100 },
		);
		expect(report).toBe(`［子 agent a${childId} 出错了：模型请求出错：假模型出错］`);
	}, 30_000);

	it("回答超过 2 万字时截断，注明后面还有多少字、完整的在哪", async () => {
		const { main } = await setup();
		await ask(main, "派:长:20005");
		const { childId } = await lastResult(main);
		const [report] = await waitForReports(main);
		const [head, ...body] = report!.split("\n");
		expect(head).toBe(`［子 agent a${childId} 回答了：长:20005］`);
		expect(body.join("\n")).toBe(
			`${SUBAGENT_NOTICE}\n${"字".repeat(20_000)}\n……（后面还有 5 字，完整的在子对话 a${childId} 里）`,
		);
	}, 30_000);

	it("两条消息被同一个回答回答了：只送回一次", async () => {
		const { server, main } = await setup();
		await ask(main, "派:慢:3");
		const { childId } = await lastResult(main);
		const child = await server.harness.conversation(childId, ctx);
		if (child === undefined) throw new Error("子对话不存在");
		await waitForToolCall(child);
		// 子 agent 正在执行工具时再发一条：工具做完以后并进这一轮，模型回答一次。
		await ask(main, `发:a${childId}:问:二`);
		const [report] = await waitForReports(main);
		await vi.waitFor(async () => {
			const relays = await server.harness.commit(
				async (tx) => (await tx.scanTasks({ conversationId: main.id, kind: RELAY_KIND }, 10)).items,
				ctx,
			);
			expect(relays.map((task) => task.state.status)).toEqual(["terminal", "terminal"]);
		});
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(await reports(main)).toEqual([report]);
		expect(report).toMatch(
			new RegExp(`^［子 agent a${childId} 回答了：(慢:3|问:二)］\\n${SUBAGENT_NOTICE}\\n答:二$`, "u"),
		);
	}, 30_000);
});

describe("子 agent：重启", () => {
	it("做到一半时关掉后端再打开：接着做完，回答只送回一次，任务只送进子对话一次", async () => {
		const { server, main, dataDir, clock, router } = await setup();
		await ask(main, "派:慢:3");
		const { childId } = await lastResult(main);
		const child = await server.harness.conversation(childId, ctx);
		if (child === undefined) throw new Error("子对话不存在");
		await waitForToolCall(child);
		await server.close();
		clock.jumpTo(T0 + 10 * 60_000);
		const reopened = await start(dataDir, {}, undefined, clock.options);
		reopened.faux.setResponses(router.responses());
		const main2 = await reopened.server.harness.conversation(main.id, ctx);
		if (main2 === undefined) throw new Error("主对话不存在");
		const [report] = await waitForReports(main2);
		expect(report).toMatch(
			new RegExp(`^［子 agent a${childId} 回答了：慢:3］\\n${SUBAGENT_NOTICE}\\n工具结果：`, "u"),
		);
		expect(report).toContain("was interrupted");
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(await reports(main2)).toHaveLength(1);
		const child2 = await reopened.server.harness.conversation(childId, ctx);
		if (child2 === undefined) throw new Error("子对话不存在");
		expect((await entries(child2)).filter((entry) => entry.kind === "pi.user").map(textOf)).toEqual(["慢:3"]);
	}, 40_000);

	it("跨过截止时间重启：按超时处理，停下子 agent，送回超时被停了", async () => {
		const { server, main, dataDir, clock, router } = await setup();
		await ask(main, "派限时:60:慢:20");
		const { childId } = await lastResult(main);
		const child = await server.harness.conversation(childId, ctx);
		if (child === undefined) throw new Error("子对话不存在");
		await waitForToolCall(child);
		await server.close();
		clock.jumpTo(T0 + 5 * 60_000);
		// 重开以后子 agent 收到"工具被打断"的结果时挂住，等送信任务停下它，结果才确定。
		router.holdAfterInterrupt = true;
		const reopened = await start(dataDir, {}, undefined, clock.options);
		reopened.faux.setResponses(router.responses());
		const main2 = await reopened.server.harness.conversation(main.id, ctx);
		if (main2 === undefined) throw new Error("主对话不存在");
		const [report] = await waitForReports(main2);
		expect(report).toBe(
			`［子 agent a${childId} 超时被停了：做满了 1 分，没做完］\n${SUBAGENT_NOTICE}\n最后说到：我先查一下`,
		);
	}, 40_000);
});

describe("子 agent：/list、搜对话、网关", () => {
	it("/list 不列子对话，对话的索引不收子对话；网关照常能看、能在子对话里说话，闲着时回答只留在子对话里", async () => {
		const { server, main } = await setup();
		await ask(main, "派:问:索引");
		const { childId } = await lastResult(main);
		await waitForReports(main);
		await waitForAnswer(main, "收到子 agent 的消息");
		const listed = (await listConversations(server.harness)).map((item) => item.conversationId);
		expect(listed).toContain(main.id);
		expect(listed).not.toContain(childId);
		const indexed = await server.harness.commit((tx) => latestEntries(tx), ctx);
		expect(indexed.map((item) => item.conversationId)).not.toContain(childId);

		const client = await connect(server.port, server.token);
		const watched = await client.request({ type: "watch", conversationId: childId });
		expect(watched.ok).toBe(true);
		const submitted = await client.request({
			type: "submit",
			conversationId: childId,
			requestId: "dev-1",
			text: "问:直接说",
		});
		expect(submitted.ok).toBe(true);
		await client.waitFor(() =>
			answers(client.views.get(childId)).some((item) => item.text === "答:直接说") ? true : undefined,
		);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(await reports(main)).toHaveLength(1);
		await client.close();
	}, 30_000);

	it("用量：子 agent 的记在子对话自己的账本上，主对话的不含它；usage 请求的合计里两个都有", async () => {
		const { server, main } = await setup();
		await ask(main, "派:问:用量");
		const { childId } = await lastResult(main);
		await waitForReports(main);
		await waitForAnswer(main, "收到子 agent 的消息");

		const client = await connect(server.port, server.token);
		/** 经网关看一个对话，读出它的账本里 faux/faux-1 那一项。 */
		const own = async (conversationId: number) => {
			const watched = await client.request({ type: "watch", conversationId });
			expect(watched.ok).toBe(true);
			const view = await client.waitFor(() => client.views.get(conversationId));
			const item = (view.docs["pi.usage"] as UsageState).models["faux/faux-1"];
			if (item === undefined) throw new Error(`对话 ${conversationId} 的账本里没有 faux/faux-1`);
			return item;
		};
		const ofMain = await own(main.id);
		const ofChild = await own(childId);
		expect(ofChild.output).toBeGreaterThan(0);
		const result = await client.request({ type: "usage" });
		if (!result.ok) throw new Error(result.error.message);
		// 根对话没有消息，合计就是主对话加子对话：主对话自己的账本不含子 agent 的。
		expect((result.value as UsageState).models["faux/faux-1"]).toMatchObject({
			input: ofMain.input + ofChild.input,
			output: ofMain.output + ofChild.output,
			cacheRead: ofMain.cacheRead + ofChild.cacheRead,
			cacheWrite: ofMain.cacheWrite + ofChild.cacheWrite,
		});
		await client.close();
	}, 30_000);

	it.runIf(linux)(
		"子对话里的 bash 不能在后台跑",
		async () => {
			const { server, main } = await setup();
			await ask(main, "派:后台:");
			const { childId } = await lastResult(main);
			const [report] = await waitForReports(main);
			expect(report).toContain("子 agent 不能起后台命令，命令最多跑 10 分钟");
			const child = await server.harness.conversation(childId, ctx);
			if (child === undefined) throw new Error("子对话不存在");
			const [bash] = await results(child);
			expect(bash).toMatchObject({ toolName: "bash", isError: true });
		},
		30_000,
	);
});
