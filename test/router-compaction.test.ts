// Router 压缩时的摘要（阶段文档 C-2 的 6.5）：Router 压缩时按 Router 专用的三栏说明请模型写摘要，写不成时这一次用
// pi-durable 内置的摘要；worker 压缩照旧用内置的。假模型按请求的系统提示认出是写 Router 摘要的、写内置摘要的、
// Router 还是 worker；别的都是真的 Harness 和 tga.db。压缩用 Conversation.compact() 手动触发。
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	type AssistantMessage,
	fauxAssistantMessage,
	type Message,
	type Models,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { Conversation, ConversationId, EntryId, EntryRecord, HookApi } from "@earendil-works/pi-durable";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { SUMMARY_OPENING } from "../src/server/compaction-summary.ts";
import { routerSummary, SUMMARY_INSTRUCTIONS, SUMMARY_SYSTEM, summaryRecord } from "../src/server/router/compaction.ts";
import { ROUTER_PROMPT } from "../src/server/router/prompt.ts";
import { startServer } from "../src/server/serve.ts";
import { fauxModels } from "./fixtures/faux-models.ts";
import { calls, entries, tempDataDir } from "./fixtures/memory-server.ts";
import { messageText } from "./fixtures/view.ts";

const ctx = BACKGROUND_CONTEXT;

/** pi-durable 内置摘要的系统提示的开头（pi-durable 没有导出它）。 */
const BUILTIN = "You are a context summarization assistant";

/**
 * 一条很长的消息：pi-ai 按 3.5 个字符一个 token 估算，约 2.1 万 token，比 pi-durable 默认保留的最近 2 万 token 多，
 * 手动压缩时只留它和它以后的，它前面的都压掉。
 */
const LONG = "这是一条很长的消息。".repeat(7500);

/** 记录里每行开头的时间：系统时区，带年份和星期。 */
const TIME = /^\[\d{4}-\d{2}-\d{2} 周[一二三四五六日] \d{2}:\d{2}\] /u;

/** 假模型写的两次 Router 摘要。 */
const FIRST = "## 分工规矩\n无\n\n## 各 worker 管过的事\n#2《日常》：记下明天 9 点开会\n\n## 分派时要注意的\n无";
const SECOND =
	"## 分工规矩\n无\n\n## 各 worker 管过的事\n#2《日常》：记下明天 9 点开会、打招呼\n\n## 分派时要注意的\n无";

/** 内置摘要的假回答。 */
const DEFAULT = "默认摘要";

/** 假模型收到的一次请求：是谁发的、发来的全部消息，以及请求里的输出上限（maxTokens）。 */
type Request = {
	readonly kind: "summary" | "builtin" | "router" | "worker";
	readonly messages: readonly Message[];
	readonly maxTokens: number | undefined;
};

/** 一次请求是谁发的：按开头的系统提示认写摘要的两种，按片段 router 认 Router，其余是 worker。 */
function kindOf(messages: readonly Message[]): Request["kind"] {
	const first = messages[0];
	const system = first?.role === "system" ? messageText(first) : "";
	if (system === SUMMARY_SYSTEM) return "summary";
	if (system.startsWith(BUILTIN)) return "builtin";
	const router = messages.some((message) => message.role === "system" && typeof message.sections?.router === "string");
	return router ? "router" : "worker";
}

/**
 * 测试里的假模型：记下每次请求。写 Router 摘要的请求按顺序用 summaries 里的回答（用完了照最后一个），内置摘要答
 * DEFAULT；Router 收到以"记一下"开头的话时 send 给 daily，工具结果以后答"已派。"，别的答"收到"；worker 答"好的，记下了"。
 */
class Script {
	readonly requests: Request[] = [];
	readonly summaries: AssistantMessage[];
	daily = 0;

	/** summaries：写 Router 摘要的请求依次用的回答。 */
	constructor(summaries: AssistantMessage[]) {
		this.summaries = summaries;
	}

	/** 交给 faux.setResponses() 的一串回答。 */
	responses() {
		return Array.from(
			{ length: 100 },
			() => (context: { messages: readonly Message[] }, options?: SimpleStreamOptions) =>
				this.answer(context, options),
		);
	}

	/** 按请求是谁发的回答。 */
	answer({ messages }: { messages: readonly Message[] }, options?: SimpleStreamOptions): AssistantMessage {
		const kind = kindOf(messages);
		this.requests.push({ kind, messages, maxTokens: options?.maxTokens });
		if (kind === "summary") {
			const count = this.requests.filter((request) => request.kind === "summary").length;
			return this.summaries[Math.min(count, this.summaries.length) - 1]!;
		}
		if (kind === "builtin") return fauxAssistantMessage(DEFAULT);
		if (kind === "worker") return fauxAssistantMessage("好的，记下了");
		if (messages.at(-1)?.role === "toolResult") return fauxAssistantMessage("已派。");
		const last = messages.findLast((message) => message.role === "user");
		// 发给 Router 的用户消息开头有发送时间，末尾附着卡片。
		const text = last === undefined ? "" : messageText(last).replace(/^\[[^\]]*\] /u, "");
		if (text.startsWith("记一下")) return calls(["worker", { action: "send", id: this.daily }]);
		return fauxAssistantMessage("收到");
	}

	/** 某一种请求，按先后。 */
	of(kind: Request["kind"]): Request[] {
		return this.requests.filter((request) => request.kind === kind);
	}
}

/** 在临时数据目录上用这个假模型启动后端，测试结束时关掉。 */
async function setup(script: Script) {
	const dataDir = await tempDataDir();
	const models = fauxModels();
	models.faux.setResponses(script.responses());
	const logs: string[] = [];
	const server = await startServer({ dataDir, port: 0, models, log: (line) => logs.push(line) });
	onTestFinished(() => server.close());
	script.daily = server.daily.id;
	return { server, logs, router: server.root, daily: server.daily };
}

/** 在对话里说一句，等它答完、空闲下来。 */
async function say(conversation: Conversation, content: string): Promise<void> {
	const submission = await conversation.submit({ type: "input", content }, ctx);
	expect((await submission.wait(ctx)).status).toBe("done");
	await conversation.waitForIdle(ctx);
}

/** 让对话手动压缩一次，等它做完。 */
async function compact(conversation: Conversation): Promise<void> {
	await conversation.compact(undefined, ctx);
	await conversation.waitForIdle(ctx);
}

/** 对话里的压缩摘要（pi.compaction）给模型的文字，按先后。 */
async function summaries(conversation: Conversation): Promise<string[]> {
	return (await entries(conversation)).flatMap((entry) =>
		entry.kind === "pi.compaction" ? [messageText(entry.model![0]!)] : [],
	);
}

/** pi-durable 包好的压缩摘要。 */
function wrapped(summary: string): string {
	return `${SUMMARY_OPENING}\n\n<summary>\n${summary}\n</summary>`;
}

/** 写 Router 摘要的请求里的记录：去掉外面的 <记录> 标签和后面的说明；格式不对时报错。 */
function recordOf(request: Request): string {
	const user = request.messages.find((message) => message.role === "user");
	const text = user === undefined ? "" : messageText(user);
	const head = "<记录>\n";
	const tail = `\n</记录>\n\n${SUMMARY_INSTRUCTIONS}`;
	expect(text.startsWith(head) && text.endsWith(tail)).toBe(true);
	return text.slice(head.length, text.length - tail.length);
}

/** Router 里说"记一下"，等《日常》答完、回报写进 Router。 */
async function remember(router: Conversation): Promise<void> {
	await say(router, "记一下：明天 9 点开会");
	await vi.waitFor(
		async () => expect((await entries(router)).some((entry) => entry.kind === "tga.worker-answer")).toBe(true),
		{ timeout: 10_000, interval: 20 },
	);
}

describe("Router 的压缩摘要", () => {
	it("Router 压缩时用三栏的说明和一行一条的记录请模型写摘要，原样放进对话，日志记用量；再压时上一次的摘要写在记录最前面", async () => {
		const script = new Script([fauxAssistantMessage(FIRST), fauxAssistantMessage(SECOND)]);
		const { router, logs, daily } = await setup(script);
		await remember(router);
		await say(router, LONG);
		await compact(router);

		expect(await summaries(router)).toEqual([wrapped(FIRST)]);
		expect(script.of("builtin")).toEqual([]);
		const [first] = script.of("summary");
		expect(first!.messages.map((message) => message.role)).toEqual(["system", "user"]);
		// 输出上限和内置的一样：min(floor(0.8 × 16384), 模型的 16384)。
		expect(first!.maxTokens).toBe(13_107);
		const record = recordOf(first!);
		const lines = record.split("\n");
		// 每行开头是时间；系统提示、留下没压的长消息都不在里面。记录按条目的先后：回报和工具结果、Router 第二步的先后
		// 看《日常》答得多快，后三行不比顺序。
		expect(lines.every((line) => TIME.test(line))).toBe(true);
		const body = lines.map((line) => line.replace(TIME, ""));
		expect(body.slice(0, 2)).toEqual(["用户：记一下：明天 9 点开会", `Router 调用 worker：send，id=${daily.id}`]);
		expect(body.slice(2).sort()).toEqual(
			[`结果：已发给 #${daily.id}《日常》。`, "Router：已派。", `［worker #${daily.id}《日常》回答了］`].sort(),
		);
		expect(record).not.toContain(ROUTER_PROMPT.slice(0, 20));
		expect(record).not.toContain("这是一条很长的消息");
		expect(logs).toContainEqual(
			expect.stringMatching(/^Router 压缩了较早的记录：输入 [1-9]\d* token，输出 [1-9]\d* token，费用未知$/u),
		);

		// 压完以后 Router 照常回答，历史开头是这段摘要。
		await say(router, "你好");
		const after = script.of("router").at(-1)!;
		const history = after.messages.filter((message) => message.role !== "system");
		expect(messageText(history[0]!)).toBe(wrapped(FIRST));

		// 再压一次：上一次的摘要去掉英文开头和标签，写在记录最前面；新的摘要换掉旧的。
		await say(router, LONG);
		await compact(router);
		const second = recordOf(script.of("summary")[1]!);
		expect(second.startsWith(`上一次的摘要：\n${FIRST}\n`)).toBe(true);
		expect(second).toMatch(/^\[[^\]]+\] 用户：你好$/mu);
		expect((await summaries(router)).at(-1)).toBe(wrapped(SECOND));
		expect(logs.filter((line) => line.startsWith("Router 压缩了较早的记录"))).toHaveLength(2);
		expect(logs.filter((line) => line.startsWith("后台报告"))).toEqual([]);
	}, 60_000);

	it.each([
		[
			"请求出错",
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "400 bad request" }),
			"error：400 bad request",
		],
		["回答被截断", fauxAssistantMessage("## 分工规矩\n写到一半", { stopReason: "length" }), "length"],
	])(
		"写摘要的%s时，这一次用内置的摘要，日志报告一行；Router 照常回答",
		async (_case, reply, why) => {
			const script = new Script([reply]);
			const { router, logs } = await setup(script);
			await remember(router);
			await say(router, LONG);
			await compact(router);

			expect(script.of("summary")).toHaveLength(1);
			expect(script.of("builtin")).toHaveLength(1);
			expect(await summaries(router)).toEqual([wrapped(DEFAULT)]);
			const reports = logs.filter((line) => line.startsWith("后台报告"));
			expect(reports).toHaveLength(1);
			expect(reports[0]).toMatch(
				/^后台报告 extension_error（任务 \d+：pi\.compaction，对话 1；扩展 tga-router）：/u,
			);
			expect(reports[0]).toContain(`Router 的摘要没写成（${why}）`);
			expect(logs.some((line) => line.startsWith("Router 压缩了较早的记录"))).toBe(false);
			await say(router, "你好");
			expect(script.of("router").at(-1)).toBeDefined();
		},
		60_000,
	);

	it("worker 压缩时不经过这个钩子，照旧用内置的摘要", async () => {
		const script = new Script([fauxAssistantMessage(FIRST)]);
		const { daily } = await setup(script);
		await say(daily, "你好");
		await say(daily, LONG);
		await compact(daily);
		expect(script.of("summary")).toEqual([]);
		expect(script.of("builtin")).toHaveLength(1);
		expect(await summaries(daily)).toEqual([wrapped(DEFAULT)]);
	}, 60_000);
});

/** 测试用的条目：只填记录用得到的字段。 */
function entry(id: number, kind: string, message: Message): EntryRecord {
	return { id: id as EntryId, conversationId: 1 as ConversationId, kind, model: [message] };
}

/** 2026-12-15 09:02（UTC）。 */
const AT = Date.UTC(2026, 11, 15, 9, 2);

/** 假的助手消息。 */
function assistant(content: AssistantMessage["content"]): Message {
	return { ...fauxAssistantMessage(content), timestamp: AT };
}

describe("Router 摘要的记录", () => {
	it("上一次的摘要写在最前面；图片写成[图片]；参数里的换行合成一行，只写给了的；结果最多 200 个字；出错的结果注明；系统提示不写", () => {
		const record = summaryRecord(
			[
				entry(1, "pi.system", { role: "system", content: "系统提示", timestamp: AT }),
				entry(2, "pi.user", {
					role: "user",
					content: [
						{ type: "text", text: "看看这张\n图" },
						{ type: "image", data: "", mimeType: "image/png" },
					],
					timestamp: AT,
				}),
				entry(
					3,
					"pi.assistant",
					assistant([
						{ type: "text", text: "我来分派" },
						{
							type: "toolCall",
							id: "c1",
							name: "worker",
							arguments: { action: "new", title: "车险", scope: "只管\n续保", background: "" },
						},
					]),
				),
				entry(4, "pi.tool-result", {
					role: "toolResult",
					toolCallId: "c1",
					toolName: "worker",
					content: [{ type: "text", text: "长".repeat(250) }],
					isError: false,
					timestamp: AT,
				}),
				entry(5, "pi.tool-result", {
					role: "toolResult",
					toolCallId: "c2",
					toolName: "worker",
					content: [{ type: "text", text: "没有 #99" }],
					isError: true,
					timestamp: AT,
				}),
				entry(6, "tga.worker-answer", { role: "user", content: "［worker #12《车险》回答了］", timestamp: AT }),
				entry(7, "pi.compaction", {
					role: "user",
					content: wrapped("## 分工规矩\n保险的事放一起"),
					timestamp: AT,
				}),
			],
			"UTC",
		);
		expect(record.split("\n")).toEqual([
			"上一次的摘要：",
			"## 分工规矩",
			"保险的事放一起",
			"[2026-12-15 周二 09:02] 用户：看看这张 图[图片]",
			"[2026-12-15 周二 09:02] Router：我来分派",
			"[2026-12-15 周二 09:02] Router 调用 worker：new，title=车险，scope=只管 续保",
			`[2026-12-15 周二 09:02] 结果：${"长".repeat(200)}……`,
			"[2026-12-15 周二 09:02] 结果（出错）：没有 #99",
			"[2026-12-15 周二 09:02] ［worker #12《车险》回答了］",
		]);
	});
});

/** 假的钩子接口：memo 存在 saved 里（先写先得），Router 的模型是 faux-1。 */
function fakeApi(saved: Record<string, string>, models: Models): HookApi {
	return {
		conversationId: 1,
		models,
		memo: async (name: string, ...rest: unknown[]) => {
			if (rest.length === 1) return saved[name];
			saved[name] ??= rest[0] as string;
			return saved[name];
		},
		snapshot: async () => ({ model: { provider: "faux", modelId: "faux-1" } }),
	} as unknown as HookApi;
}

describe("Router 摘要的 memo", () => {
	it("这一次压缩的 memo 里已有同一范围的摘要时直接交出、不请模型；范围变了（保留的第一条不同）重新请一次", async () => {
		const setup = fauxModels();
		setup.faux.setResponses([fauxAssistantMessage("新摘要")]);
		const saved: Record<string, string> = { "tga-router.summary.7": "旧摘要" };
		const logs: string[] = [];
		const options = { timeZone: "UTC", log: (line: string) => logs.push(line), now: () => AT };
		const api = fakeApi(saved, setup.models);
		expect(await routerSummary({ entries: [], firstKept: 7 }, api, ctx, options)).toEqual({ summary: "旧摘要" });
		expect(setup.faux.state.callCount).toBe(0);
		expect(logs).toEqual([]);
		expect(await routerSummary({ entries: [], firstKept: 9 }, api, ctx, options)).toEqual({ summary: "新摘要" });
		expect(setup.faux.state.callCount).toBe(1);
		expect(saved["tga-router.summary.9"]).toBe("新摘要");
		expect(logs).toHaveLength(1);
	});
});
