// Router（阶段文档 C-1 第 2、3 步）经过后端的测试：Router 的系统提示和工具、《日常》、工具 worker 的四个动作和出错说明、
// 派活的消息、派活任务（对方正忙时插话、重启后不重复放）、回报（各种起因、没答成、写入不叫醒 Router）、卡片、
// 发给 #1 的话一律排队。Router 和 worker 共用一个假模型：按系统提示里有没有片段 router 认出是谁，按消息里的指令回答；
// 别的都是真的 Harness、tga.db 和本机模式的执行环境。
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	type AssistantMessage,
	fauxAssistantMessage,
	type Message,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { type Conversation, type ConversationId, InboxDoc, LiveDoc, type UserInput } from "@earendil-works/pi-durable";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
	AUTOMATIC_REQUEST_PREFIXES,
	BACKGROUND_HEADER,
	dispatchOrigin,
	HEADER_END,
	NOTES_HEAD,
	SCHEDULE_HEADER,
	SUBAGENT_HEADER,
	SUBAGENT_NOTICE,
	withoutDispatchTail,
} from "../src/server/header-line.ts";
import { userText } from "../src/server/memory/recall.ts";
import { answerLines, cardHead, cardText, statusLine, type WorkerStatus } from "../src/server/router/cards.ts";
import { DISPATCH_KIND } from "../src/server/router/dispatch.ts";
import { ROUTER_PROMPT, WORKER_TOOL_DESCRIPTION } from "../src/server/router/prompt.ts";
import {
	causeOf,
	clippedAnswer,
	REPORT_KIND,
	type ReportInput,
	reportTask,
	TEXT_LIMIT,
} from "../src/server/router/report.ts";
import { DAILY_TITLE, ROUTER_ID, RouterDoc, WorkerDoc } from "../src/server/router/worker.ts";
import { type Server, startServer } from "../src/server/serve.ts";
import { anchorTask, SubagentDoc } from "../src/server/subagent/child.ts";
import { fauxModels } from "./fixtures/faux-models.ts";
import { calls, entries, results, tempDataDir, userEntryIds } from "./fixtures/memory-server.ts";
import { connect, createWorker } from "./fixtures/test-client.ts";
import { messageText } from "./fixtures/view.ts";

const ctx = BACKGROUND_CONTEXT;

/** 发给模型的用户消息开头的时间标记。 */
const STAMP = /^\[\d{4}-\d{2}-\d{2} 周[一二三四五六日] \d{2}:\d{2} [+-]\d{2}:\d{2}\] /;

/** 卡片的第一行，一共几个随 worker 的数量变（cardHead()）。 */
const CARD_LINE = /（以下是现在各 worker 的情况，一共 \d+ 个，后端自动附的，不是用户说的）/u;

/** 假模型收到的一次请求：是谁、最后一条非系统消息的文字、生效的片段和工具、最后一条用户消息的文字。 */
type Request = {
	readonly who: "router" | "worker";
	readonly text: string;
	readonly sections: Record<string, string>;
	readonly tools: string[];
	readonly lastUser: string;
};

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

/** 一次请求里提供的工具：按系统消息依次加上、撤掉。 */
function toolsOf(messages: readonly Message[]): string[] {
	const tools: string[] = [];
	for (const message of messages) {
		if (message.role !== "system") continue;
		for (const { name } of message.toolsRemoved ?? []) tools.splice(tools.indexOf(name), 1);
		for (const { name } of message.toolsAdded ?? []) if (!tools.includes(name)) tools.push(name);
	}
	return tools;
}

/**
 * 测试里的假模型：记下每次请求，按最后一条非系统消息里的指令回答。Router 的指令：行首的路由:<JSON>（调用 worker，JSON 是参数，
 * 数组是同一次调几个）、卡住路由:<名字>（挂住，放行以后再看别的指令）、路由出错；worker 的指令：卡住:<名字>（挂住）、
 * 模型出错、调工具（调一次 recall，让一轮里有工具调用）。工具结果原样复述，别的回答第一行。卡片和开头的时间标记不算在指令里。
 */
class Script {
	readonly requests: Request[] = [];
	readonly #gates = new Map<string, PromiseWithResolvers<void>>();

	/** 交给 faux.setResponses() 的一串回答。 */
	responses() {
		return Array.from(
			{ length: 300 },
			() => (context: { messages: readonly Message[] }, options?: SimpleStreamOptions) =>
				this.answer(context, options),
		);
	}

	/** 放行一个名字：正在挂住的回答和以后再挂这个名字的回答都放行。 */
	release(name: string): void {
		this.#gate(name).resolve();
	}

	/** 这个名字的闸门，第一次用到时建。 */
	#gate(name: string): PromiseWithResolvers<void> {
		let gate = this.#gates.get(name);
		if (gate === undefined) {
			gate = Promise.withResolvers<void>();
			this.#gates.set(name, gate);
		}
		return gate;
	}

	/** 挂住一次回答，直到放行（released）或者请求被中止（aborted）。 */
	#hold(name: string, options: SimpleStreamOptions | undefined): Promise<"released" | "aborted"> {
		return new Promise((resolve) => {
			const signal = options?.signal;
			void this.#gate(name).promise.then(() => resolve("released"));
			if (signal?.aborted) resolve("aborted");
			else signal?.addEventListener("abort", () => resolve("aborted"), { once: true });
		});
	}

	/** 按最后一条非系统消息回答（Router 和 worker 都走这里）。 */
	async answer(context: { messages: readonly Message[] }, options?: SimpleStreamOptions): Promise<AssistantMessage> {
		const { messages } = context;
		const sections = sectionsOf(messages);
		const who = "router" in sections ? "router" : "worker";
		const last = messages.findLast((message) => message.role !== "system");
		const lastUser = messages.findLast((message) => message.role === "user");
		const text = last === undefined ? "" : messageText(last);
		this.requests.push({
			who,
			text,
			sections,
			tools: toolsOf(messages),
			lastUser: lastUser === undefined ? "" : messageText(lastUser),
		});
		// 上一次回答以后有工具结果，就复述最后一个：Router 调工具的这一步里 worker 答完时，回报的记号排在工具结果后面。
		const results = messages.slice(messages.findLastIndex((message) => message.role === "assistant") + 1);
		const result = results.findLast((message) => message.role === "toolResult");
		if (result !== undefined)
			return fauxAssistantMessage(`${who === "router" ? "Router" : "worker"}：${messageText(result)}`);
		// 带图片的消息，时间标记是单独的一段文字，拼起来后面没有空格。
		const body = (text.split(CARD_LINE)[0] ?? "").replace(/^\[[^\]]*\] ?/u, "");
		const hold = (who === "router" ? /卡住路由:(\w+)/u : /卡住:(\w+)/u).exec(body);
		if (hold !== null && (await this.#hold(hold[1]!, options)) === "aborted") return fauxAssistantMessage("被停下了");
		const error = who === "router" ? "路由出错" : "模型出错";
		if (body.includes(error)) return fauxAssistantMessage([], { stopReason: "error", errorMessage: "假模型出错" });
		if (who === "worker" && body.includes("调工具"))
			return calls(["recall", { action: "search_notes", query: "插话" }]);
		if (who === "router") {
			const call = /^路由:(.+)$/mu.exec(body);
			if (call !== null) {
				type Args = Parameters<typeof calls>[0][1];
				const args = JSON.parse(call[1]!) as Args | Args[];
				return calls(
					...(Array.isArray(args) ? args : [args]).map((item): [string, typeof item] => ["worker", item]),
				);
			}
		}
		if (hold !== null) return fauxAssistantMessage(`放行了 ${hold[1]}`);
		return fauxAssistantMessage(`${who === "router" ? "Router" : "worker"} 答：${body.split("\n")[0]}`);
	}
}

/** 在 dataDir 上用这个假模型启动后端（预设的回答在启动前就交给假模型，重启以后接着做的请求也有回答），测试结束时关掉。 */
async function startWith(dataDir: string, script: Script) {
	const setup = fauxModels();
	setup.faux.setResponses(script.responses());
	const logs: string[] = [];
	const server = await startServer({ dataDir, port: 0, models: setup, log: (line) => logs.push(line) });
	onTestFinished(() => server.close());
	return { server, logs, router: server.root, daily: server.daily };
}

/** 在临时数据目录上启动后端。 */
async function setup() {
	const dataDir = await tempDataDir();
	const script = new Script();
	return { dataDir, script, ...(await startWith(dataDir, script)) };
}

/** 在 Router 里说一句，等 Router 答完、空闲下来。 */
async function say(router: Conversation, content: UserInput): Promise<void> {
	const submission = await router.submit({ type: "input", content }, ctx);
	expect((await submission.wait(ctx)).status).toBe("done");
	await router.waitForIdle(ctx);
}

/** 所有派活任务（连结束了的），按编号。 */
function dispatches(server: Server) {
	return server.harness.commit(async (tx) => (await tx.scanTasks({ kind: DISPATCH_KIND }, 100)).items, ctx);
}

/**
 * 等所有派活任务都结束、所有 worker 都闲下来：放进去的消息都答完了（或者没答成），回报也写完了。回执在回答时就结算，
 * 回报任务做完之前 worker 还算忙，所以还要等 worker 的 pi.live 里没有 run。
 */
function settled(server: Server): Promise<void> {
	return vi.waitFor(
		async () => {
			const tasks = await dispatches(server);
			expect(tasks.every((task) => task.state.status === "terminal")).toBe(true);
			const busy = await server.harness.commit(async (tx) => {
				const found: number[] = [];
				for (const record of (await tx.scanConversations({}, 200)).items) {
					if (record.id === ROUTER_ID || record.owner !== undefined) continue;
					if ((await tx.doc(LiveDoc, record.id)).run !== undefined) found.push(record.id);
				}
				return found;
			}, ctx);
			expect(busy).toEqual([]);
		},
		{ timeout: 10_000, interval: 20 },
	);
}

/** Router 对话里回报写下的条目（tga.worker-input、-answer、-failed），按先后：种类、data 和给模型看的那一行。 */
async function markers(router: Conversation) {
	return (await entries(router)).flatMap((entry) =>
		entry.kind.startsWith("tga.worker-")
			? [{ kind: entry.kind, data: entry.data, model: messageText(entry.model![0]!) }]
			: [],
	);
}

/** 一个对话里最后一条回答的条目编号。 */
async function lastAnswer(conversation: Conversation): Promise<number> {
	return (await entries(conversation)).findLast((entry) => entry.kind === "pi.assistant")!.id;
}

/** 一个对话里条目的种类，按先后，不算系统提示（pi.system）。 */
async function kindsOf(conversation: Conversation): Promise<string[]> {
	return (await entries(conversation)).map((entry) => entry.kind).filter((kind) => kind !== "pi.system");
}

/** 所有回报任务（连结束了的），按编号。 */
function reportTasks(server: Server) {
	return server.harness.commit(async (tx) => (await tx.scanTasks({ kind: REPORT_KIND }, 100)).items, ctx);
}

/** 一个对话里用户消息的内容，按顺序。 */
async function received(conversation: Conversation): Promise<UserInput[]> {
	return (await entries(conversation)).flatMap((entry) => {
		const message = entry.model?.[0];
		return entry.kind === "pi.user" && message?.role === "user" ? [message.content] : [];
	});
}

/** Router 调用 worker 的结果，按顺序。 */
async function workerResults(router: Conversation) {
	return (await results(router)).filter((result) => result.toolName === "worker");
}

/** 找一个对话；找不到时报错。 */
async function conversationOf(server: Server, id: number): Promise<Conversation> {
	const conversation = await server.harness.conversation(id as ConversationId, ctx);
	if (conversation === undefined) throw new Error(`没有对话 ${id}`);
	return conversation;
}

/** 派活消息末尾的提示那一行：worker 是收到消息的那个（#12《车险》，没有标题时 #12）。 */
function hint(entry: number, worker: string): string {
	return `（这句经 Router 转给你，你就是 worker ${worker}；原话在条目 ${entry}，要看用户前面还说了什么，用 recall 看前后文。如果这明显不是你这一块的事，不要照做，直接说明）`;
}

/** 对话的数量（连子对话）。 */
async function conversationCount(server: Server): Promise<number> {
	return (await server.harness.commit((tx) => tx.scanConversations({}, 200), ctx)).items.length;
}

describe("Router 的请求", () => {
	it("Router 只选用 tga-router：只有基本说明和工具 worker，用户消息带发送时间、末尾附卡片；worker 选用其余的扩展，照旧有 TGA 的片段和工具，没有 Router 的", async () => {
		const dataDir = await tempDataDir();
		await writeFile(join(dataDir, "TGA.md"), "## 用户\n称呼：小林\n");
		const script = new Script();
		const { router, daily } = await startWith(dataDir, script);
		await say(router, "你好");
		const [asked] = script.requests;
		expect(asked?.who).toBe("router");
		expect(Object.keys(asked!.sections)).toEqual(["router"]);
		expect(asked!.sections.router).toBe(`<router>\n${ROUTER_PROMPT}\n</router>`);
		// C-2：问分发的事看卡片（开头写着一共几个）或用 list，历史开头的三栏摘要是后端写的（6.5、6.6）。
		expect(ROUTER_PROMPT).toContain("看最后那段各 worker 的情况回答，开头一行写着一共几个，也可以用 list 查");
		expect(ROUTER_PROMPT).toContain("问哪句话给了谁，看历史里你调用 worker 的记录");
		expect(ROUTER_PROMPT).toContain("历史开头如果有一段分三栏");
		expect(WORKER_TOOL_DESCRIPTION).toContain("so the cards are usually enough");
		expect(asked!.tools).toEqual(["worker"]);
		// 挂在 #1 名下的记忆整理任务不靠 #1 选用的扩展（dreaming/task.ts 的 dreamingTask()），所以 #1 只有这一个。
		expect((await router.agent(ctx)).extensions.map((extension) => extension.name)).toEqual(["tga-router"]);
		expect(asked!.lastUser).toMatch(STAMP);
		expect(asked!.lastUser.replace(STAMP, "")).toBe(
			`你好\n\n${cardHead(1)}\n#${daily.id} 日常（零碎的话都交给它）｜还没有回答过`,
		);
		// 存下来的消息不带时间和卡片。
		expect(await received(router)).toEqual(["你好"]);

		const submission = await daily.submit({ type: "input", content: "你好" }, ctx);
		await submission.wait(ctx);
		const workerRequest = script.requests.at(-1)!;
		expect(workerRequest.who).toBe("worker");
		expect(Object.keys(workerRequest.sections)).toEqual(["tga_md", "memory", "environment", "skills"]);
		expect(workerRequest.tools).toContain("bash");
		expect(workerRequest.tools).toContain("subagent");
		expect(workerRequest.tools).not.toContain("worker");
		expect(workerRequest.lastUser).not.toMatch(CARD_LINE);
		expect((await daily.agent(ctx)).extensions.map((extension) => extension.name)).toEqual([
			"coding-tools",
			"tga",
			"tga-report",
		]);
	});

	it("TGA-Router.md：没有时不放片段 router_md；有内容时放全文；读不了时沿用已经显示的，后端日志记一行；删掉以后撤掉", async () => {
		const { dataDir, script, router, logs } = await setup();
		const path = join(dataDir, "TGA-Router.md");
		const routerMd = () => script.requests.filter((request) => request.who === "router").at(-1)?.sections.router_md;

		await say(router, "第一句");
		expect(routerMd()).toBeUndefined();

		await writeFile(path, "\uFEFF保险的事都放一起\r\n");
		await say(router, "第二句");
		const shown =
			"<router_md>\n下面是 TGA-Router.md 的全文，是开发者手写的分工规矩；和上面的说明不一致时以它为准。\n\n保险的事都放一起\n</router_md>";
		expect(routerMd()).toBe(shown);

		await rm(path);
		await mkdir(path);
		await say(router, "第三句");
		expect(routerMd()).toBe(shown);
		const reports = logs.filter((line) => line.startsWith("后台报告 extension_error"));
		expect(reports).toHaveLength(1);
		expect(reports[0]).toMatch(/^后台报告 extension_error（任务 \d+：pi\.generation，对话 1；扩展 tga-router）：/);
		expect(reports[0]).toContain("EISDIR");

		await rm(path, { recursive: true });
		await say(router, "第四句");
		expect(routerMd()).toBeUndefined();
	});
});

describe("《日常》", () => {
	it("启动时建好：没有归属，标题是日常，模型和 Router 一样，#1 记着它的编号；重启以后不再建", async () => {
		const dataDir = await tempDataDir();
		const script = new Script();
		const first = await startWith(dataDir, script);
		const id = first.daily.id;
		expect(id).not.toBe(1);
		const { harness } = first.server;
		expect(await harness.snapshot(RouterDoc, 1 as ConversationId, ctx)).toEqual({ daily: id });
		expect(await harness.snapshot(WorkerDoc, id, ctx)).toEqual({ title: DAILY_TITLE });
		expect((await harness.commit((tx) => tx.conversation(id), ctx))?.owner).toBeUndefined();
		expect((await first.daily.agent(ctx)).model).toEqual((await first.router.agent(ctx)).model);
		const count = await conversationCount(first.server);
		await first.server.close();

		const second = await startWith(dataDir, script);
		expect(second.daily.id).toBe(id);
		expect(await conversationCount(second.server)).toBe(count);
	});
});

describe("工具 worker", () => {
	it("new：建出没有归属的 worker，标题、模型和 Router 一样；放进去的是开发者的这一句加提示，请求编号是 dispatch:<任务编号>", async () => {
		const { server, router } = await setup();
		const said = '路由:{"action":"new","title":"车险"}\n查三家公司的车险报价';
		await say(router, said);
		await settled(server);

		const [result] = await workerResults(router);
		const id = Number(result?.details?.id);
		expect(result).toEqual({
			toolName: "worker",
			isError: false,
			text: `已新建 #${id}《车险》。`,
			details: { action: "new", id, title: "车险" },
		});
		const worker = await conversationOf(server, id);
		expect((await server.harness.commit((tx) => tx.conversation(id as ConversationId), ctx))?.owner).toBeUndefined();
		expect(await server.harness.snapshot(WorkerDoc, id as ConversationId, ctx)).toEqual({ title: "车险" });
		expect((await worker.agent(ctx)).model).toEqual((await router.agent(ctx)).model);
		const [entry] = await userEntryIds(router);
		expect(await received(worker)).toEqual([`${said}\n\n${hint(entry!, `#${id}《车险》`)}`]);

		const [task] = await dispatches(server);
		const submission = await server.harness.commit(
			(tx) => tx.submissionByRequest(id as ConversationId, `dispatch:${task!.id}`),
			ctx,
		);
		expect(submission).toMatchObject({ type: "input", status: "done" });
		expect((await entries(worker)).filter((item) => item.kind === "pi.assistant")).toHaveLength(1);
		// 调完工具以后 Router 再说一句（这里是假模型复述结果）。
		expect(
			(await entries(router))
				.filter((item) => item.kind === "pi.assistant")
				.map((item) => messageText(item.model![0]!)),
		).toEqual(["", `Router：已新建 #${id}《车险》。`]);
	});

	it("send：只带开发者这一句，前面的话不带（照旧写了 previous 也不认）；备注写在原话后面、提示前面；编号写成 #12 也认；给了标题就改名", async () => {
		const { server, router, daily } = await setup();
		await say(router, "第一句");
		await say(router, "第二句");
		// previous 是 9.7 删掉的参数：参数表是开放的，模型照旧写了也不出错、不多带。
		const third = `路由:{"action":"send","id":"#${daily.id}","previous":2,"title":"杂事","scope":"只管机票","background":"接 #13：周三去成都"}\n第三句`;
		await say(router, third);
		await settled(server);

		const [result] = await workerResults(router);
		expect(result).toEqual({
			toolName: "worker",
			isError: false,
			text: `已发给 #${daily.id}《杂事》。`,
			details: { action: "send", id: daily.id, title: "杂事", renamedFrom: DAILY_TITLE },
		});
		expect(await server.harness.snapshot(WorkerDoc, daily.id, ctx)).toEqual({ title: "杂事" });
		const entryIds = await userEntryIds(router);
		expect(await received(daily)).toEqual([
			[
				third,
				// 改了名，提示里写新的标题。
				[NOTES_HEAD, "范围：只管机票", "背景：接 #13：周三去成都", hint(entryIds[2]!, `#${daily.id}《杂事》`)].join(
					"\n",
				),
			].join("\n\n"),
		]);
	});

	it("send：只有空白的备注当作没写；给的标题和现在的一样时不算改名", async () => {
		const { server, router, daily } = await setup();
		const said = `路由:{"action":"send","id":${daily.id},"title":"${DAILY_TITLE}","scope":"  ","background":" \\n "}\n要一份清单`;
		await say(router, said);
		await settled(server);
		const [result] = await workerResults(router);
		expect(result?.details).toEqual({ action: "send", id: daily.id, title: DAILY_TITLE });
		const [entry] = await userEntryIds(router);
		expect(await received(daily)).toEqual([`${said}\n\n${hint(entry!, `#${daily.id}《日常》`)}`]);
	});

	it("send：标题和备注里的换行、连续空白合成一个空格；末尾那几行照样认得出，去掉以后正好是原话", async () => {
		const { server, router, daily } = await setup();
		const said = `路由:{"action":"send","id":${daily.id},"title":"成都\\n出差","scope":"只管机票\\n  这一件","background":"接 #13：\\r\\n周三去成都"}\n订周三的机票`;
		await say(router, said);
		await settled(server);
		const [result] = await workerResults(router);
		expect(result?.details).toEqual({ action: "send", id: daily.id, title: "成都 出差", renamedFrom: DAILY_TITLE });
		expect(await server.harness.snapshot(WorkerDoc, daily.id, ctx)).toEqual({ title: "成都 出差" });
		const [entry] = await userEntryIds(router);
		const [content] = await received(daily);
		expect(content).toBe(
			[
				said,
				[
					NOTES_HEAD,
					"范围：只管机票 这一件",
					"背景：接 #13： 周三去成都",
					hint(entry!, `#${daily.id}《成都 出差》`),
				].join("\n"),
			].join("\n\n"),
		);
		// 换行留在里面的话，备注会被当成原话收进索引和记忆整理，同一句拆给几个 worker 时也认不出是同一句。
		expect(withoutDispatchTail(content as string)).toBe(said);
		expect(dispatchOrigin(content as string)).toBe(entry);
	});

	it("带图片的话：图片原样带过去，提示另起一段文字", async () => {
		const { server, router, daily } = await setup();
		const content: UserInput = [
			{ type: "text", text: `路由:{"action":"send","id":${daily.id}}\n看看这张图` },
			{ type: "image", data: "AAAA", mimeType: "image/png" },
		];
		await say(router, content);
		await settled(server);
		const [entry] = await userEntryIds(router);
		expect(await received(daily)).toEqual([
			[...content, { type: "text", text: `\n\n${hint(entry!, `#${daily.id}《日常》`)}` }],
		]);
	});

	it("提示里写明收到的是哪个 worker：没有标题的（开发者 /new 建的、还没说过话）只写编号", async () => {
		const { server, router } = await setup();
		const client = await connect(server.port, server.token);
		onTestFinished(() => client.close());
		const id = await createWorker(client);
		const said = `路由:{"action":"send","id":${id}}\n帮我看看`;
		await say(router, said);
		await settled(server);
		const [entry] = await userEntryIds(router);
		expect(await received(await conversationOf(server, id))).toEqual([`${said}\n\n${hint(entry!, `#${id}`)}`]);
	});

	it("参数不对时出错，说明怎么改，不派活", async () => {
		const { server, router, daily } = await setup();
		// 子 agent 的子对话有归属，不是 worker。
		const child = await daily.commit(async (tx) => {
			const anchor = await tx.createTask(anchorTask, null, {
				ownership: { kind: "conversation" },
				background: true,
			});
			return (await tx.createConversation({ ownership: { kind: "task", taskId: anchor } })).id;
		}, ctx);
		const wrong = [
			{ action: "new" },
			{ action: "new", title: "  " },
			{ action: "new", title: "一二三四五六七八九十一二三四五六七八九十一" },
			{ action: "send" },
			{ action: "send", id: 1 },
			{ action: "send", id: "#99999" },
			{ action: "send", id: "十二" },
			{ action: "send", id: child },
			{ action: "send", id: daily.id, scope: "字".repeat(51) },
			{ action: "send", id: daily.id, background: "字".repeat(51) },
			{ action: "stop" },
		];
		await say(router, `路由:${JSON.stringify(wrong)}`);

		const found = await workerResults(router);
		expect(found.map((result) => result.isError)).toEqual(wrong.map(() => true));
		const expected = [
			"新建（new）要给 title：这一块事是什么，1 到 20 个字；scope、background 选填",
			"title 不能是空的：写这一块事是什么，1 到 20 个字",
			"title 最多 20 个字，现在 21 个字，写短一点",
			"发（send）要给 id：worker 的编号，比如 12；title、scope、background 选填",
			"#1 是你自己",
			"没有 worker #99999；现有的见最后的卡片，或者用 list 查",
			"编号 十二 认不出：写 worker 的编号，比如 12 或 #12",
			`没有 worker #${child}；现有的见最后的卡片，或者用 list 查`,
			"scope 最多 50 个字，现在 51 个字，写短一点",
			"background 最多 50 个字，现在 51 个字，写短一点",
			"停（stop）要给 id：worker 的编号，比如 12",
		];
		for (const [index, text] of expected.entries()) expect(found[index]?.text).toContain(text);
		expect(await dispatches(server)).toEqual([]);
		expect(await received(daily)).toEqual([]);
	});

	it('标题"日常"留给《日常》：new 一个叫日常的、把别的 worker 改名成日常都出错，写明《日常》是几号，不建、不改名、不派活', async () => {
		const { server, router, daily } = await setup();
		await say(router, '路由:{"action":"new","title":"车险"}\n查报价');
		await settled(server);
		const workerId = Number((await workerResults(router))[0]?.details?.id);
		const count = await conversationCount(server);

		await say(
			router,
			`路由:[{"action":"new","title":" 日常 "},{"action":"send","id":${workerId},"title":"日常"}]\n记一下`,
		);
		const [, created, renamed] = await workerResults(router);
		expect(created?.isError).toBe(true);
		expect(created?.text).toContain(
			`《日常》已经有了，是 #${daily.id}：零碎的话用 send 发给它；要新开一块事，换一个具体的标题`,
		);
		expect(renamed?.isError).toBe(true);
		expect(renamed?.text).toContain(`标题"日常"留给 #${daily.id}《日常》，换一个标题`);
		expect(await conversationCount(server)).toBe(count);
		expect(await server.harness.snapshot(WorkerDoc, workerId as ConversationId, ctx)).toEqual({ title: "车险" });
		expect(await dispatches(server)).toHaveLength(1);
	});

	it("stop：在做时停下（派活任务不写也不出错），闲着时说没在做事", async () => {
		const { server, script, router, daily } = await setup();
		await say(router, `路由:{"action":"send","id":${daily.id}}\n卡住:w1`);
		await vi.waitFor(async () => expect((await server.harness.snapshot(LiveDoc, daily.id, ctx))?.run).toBeDefined());

		await say(router, `路由:{"action":"stop","id":${daily.id}}`);
		await settled(server);
		const live = await server.harness.snapshot(LiveDoc, daily.id, ctx);
		expect(live?.run).toBeUndefined();
		expect(live?.runFailure?.reason).toBe("aborted");
		await say(router, `路由:{"action":"stop","id":${daily.id}}`);
		const [, stopped, idle] = await workerResults(router);
		expect(stopped).toMatchObject({
			isError: false,
			text: `停了 #${daily.id}《日常》。`,
			details: { action: "stop", id: daily.id, title: DAILY_TITLE, stopped: true },
		});
		expect(idle).toMatchObject({
			isError: false,
			text: `#${daily.id}《日常》现在没在做事。`,
			details: { action: "stop", id: daily.id, title: DAILY_TITLE, stopped: false },
		});
		expect((await dispatches(server)).map((task) => task.state)).toMatchObject([
			{ status: "terminal", outcome: { status: "completed" } },
		]);
		// 被停下的一轮：没有回答了，派活任务也不写没答成（6.5）。
		expect(await markers(router)).toEqual([]);
		script.release("w1");
	});

	it("stop：上一轮没答成、收件箱里还排着话时也算在做事，停下会撤掉排着的话", async () => {
		const { server, script, router, daily } = await setup();
		await say(router, `路由:{"action":"send","id":${daily.id}}\n卡住:w2\n模型出错`);
		await vi.waitFor(async () => expect((await server.harness.snapshot(LiveDoc, daily.id, ctx))?.run).toBeDefined());
		const queued = await daily.submit({ type: "input", content: "排着的话", whenBusy: "followUp" }, ctx);
		script.release("w2");
		// 这一轮出错以后，排着的话留在收件箱里，不会自己往下走（afterFailedRun 是 keep）。
		await vi.waitFor(async () => {
			const live = await server.harness.snapshot(LiveDoc, daily.id, ctx);
			expect(live?.run).toBeUndefined();
			expect(live?.runFailure).toBeDefined();
		});
		expect((await server.harness.snapshot(InboxDoc, daily.id, ctx))?.items).toHaveLength(1);

		await say(router, `路由:{"action":"stop","id":${daily.id}}`);
		expect((await workerResults(router)).at(-1)?.details).toEqual({
			action: "stop",
			id: daily.id,
			title: DAILY_TITLE,
			stopped: true,
		});
		expect((await server.harness.snapshot(InboxDoc, daily.id, ctx))?.items).toEqual([]);
		expect(await queued.wait(ctx)).toMatchObject({ status: "unanswered", reason: "aborted" });
	});

	it("list：第一行写一共几个，下面每个 worker 一行，和卡片里每段的第一行一样，按编号排", async () => {
		const { server, router, daily } = await setup();
		await say(router, `路由:{"action":"send","id":${daily.id}}\n你好`);
		await say(router, '路由:{"action":"new","title":"车险"}\n查报价');
		await settled(server);
		await say(router, '路由:{"action":"list"}');
		const listed = (await workerResults(router)).at(-1);
		const workerId = Number((await workerResults(router))[1]?.details?.id);
		expect(listed?.isError).toBe(false);
		expect(listed?.details).toEqual({ action: "list", count: 2 });
		expect(listed?.text.split("\n")).toEqual([
			"一共 2 个 worker：",
			expect.stringMatching(new RegExp(`^#${daily.id} 日常（零碎的话都交给它）｜闲着，\\d{2}:\\d{2} 答完$`)),
			expect.stringMatching(new RegExp(`^#${workerId} 车险｜闲着，\\d{2}:\\d{2} 答完$`)),
		]);
	});
});

describe("派活任务", () => {
	it("worker 正忙时插话：放进收件箱的是 steer，这一步做完以后并进去，两句都答完", async () => {
		const { server, script, router, daily } = await setup();
		await say(router, `路由:{"action":"send","id":${daily.id}}\n卡住:w1`);
		await vi.waitFor(async () => expect((await server.harness.snapshot(LiveDoc, daily.id, ctx))?.run).toBeDefined());
		await say(router, `路由:{"action":"send","id":${daily.id}}\n第二件事`);
		await vi.waitFor(async () => {
			const inbox = await server.harness.snapshot(InboxDoc, daily.id, ctx);
			expect(inbox?.items.map((item) => item.mode)).toEqual(["steer"]);
		});

		script.release("w1");
		await settled(server);
		const tasks = await dispatches(server);
		expect(tasks).toHaveLength(2);
		for (const task of tasks) {
			const submission = await server.harness.commit(
				(tx) => tx.submissionByRequest(daily.id, `dispatch:${task.id}`),
				ctx,
			);
			expect(submission).toMatchObject({ type: "input", status: "done" });
		}
		const contents = (await received(daily)).map(String);
		expect(contents).toHaveLength(2);
		expect(contents[0]).toContain("卡住:w1");
		expect(contents[1]).toContain("第二件事");
	});

	it("后端在等回执时重启：派活任务从头重跑，用同一个请求编号拿回原来的那条，worker 只收到一次", async () => {
		const { dataDir, script, server, router, daily } = await setup();
		await say(router, `路由:{"action":"send","id":${daily.id}}\n卡住:w2`);
		await vi.waitFor(async () => expect((await server.harness.snapshot(LiveDoc, daily.id, ctx))?.run).toBeDefined());
		const [task] = await dispatches(server);
		expect(task?.state.status).not.toBe("terminal");
		await server.close();
		script.release("w2");

		const again = await startWith(dataDir, script);
		await settled(again.server);
		expect((await dispatches(again.server)).map((item) => item.state)).toMatchObject([
			{ status: "terminal", outcome: { status: "completed" } },
		]);
		const contents = (await received(again.daily)).map(String);
		expect(contents).toHaveLength(1);
		expect(contents[0]).toContain("卡住:w2");
		const submission = await again.server.harness.commit(
			(tx) => tx.submissionByRequest(again.daily.id, `dispatch:${task!.id}`),
			ctx,
		);
		expect(submission).toMatchObject({ type: "input", status: "done" });
	});
});

describe("回报", () => {
	it("Router 派的一轮：worker 答完，Router 里多一条回答了，data 带回答的文字；Router 不被叫醒", async () => {
		const { server, script, router, daily } = await setup();
		await say(router, `路由:{"action":"send","id":${daily.id}}\n查一下天气`);
		await settled(server);
		expect(await markers(router)).toEqual([
			{
				kind: "tga.worker-answer",
				data: {
					worker: daily.id,
					title: DAILY_TITLE,
					answer: await lastAnswer(daily),
					cause: "router",
					text: `worker 答：路由:{"action":"send","id":${daily.id}}`,
				},
				model: `［worker #${daily.id}《日常》回答了］`,
			},
		]);
		// 写入不叫醒 Router：它只回应过开发者的那一句（调工具、再说一句），之后没有再请求模型。
		expect(script.requests.filter((request) => request.who === "router")).toHaveLength(2);
		expect((await server.harness.snapshot(LiveDoc, router.id, ctx))?.run).toBeUndefined();
	});

	it("开发者直接在 worker 里说的：先写原话（时间是原话的）和发给了谁，再写回答了", async () => {
		const { script, router, daily } = await setup();
		const submission = await daily.submit({ type: "input", content: "明天几号", requestId: "cli-1" }, ctx);
		expect((await submission.wait(ctx)).status).toBe("done");
		await daily.waitForIdle(ctx);
		const user = (await entries(daily)).find((entry) => entry.kind === "pi.user")!;
		expect(await markers(router)).toEqual([
			{
				kind: "tga.worker-input",
				data: { worker: daily.id, title: DAILY_TITLE, entry: user.id, text: "明天几号" },
				model: `明天几号\n［已发给 worker #${daily.id}《日常》］`,
			},
			{
				kind: "tga.worker-answer",
				data: {
					worker: daily.id,
					title: DAILY_TITLE,
					answer: await lastAnswer(daily),
					cause: "direct",
					text: "worker 答：明天几号",
				},
				model: `［worker #${daily.id}《日常》回答了］`,
			},
		]);
		const input = (await entries(router)).find((entry) => entry.kind === "tga.worker-input");
		expect(input?.model?.[0]?.timestamp).toBe(user.model?.[0]?.timestamp);
		expect(script.requests.some((request) => request.who === "router")).toBe(false);
	});

	it("定时任务、后台命令、子 agent 送回的：只写回答了，写明起因和编号", async () => {
		const { router, daily } = await setup();
		const sent = [
			{
				requestId: "schedule:5200:1797000000000",
				content: `${SCHEDULE_HEADER}5200，到点了${HEADER_END}\n该开会了`,
				cause: "schedule",
				causeId: "s5200",
				tail: "：定时任务 s5200",
			},
			{
				requestId: "bg-command:5300",
				content: `${BACKGROUND_HEADER}5300 跑完了${HEADER_END}\n输出：ok`,
				cause: "background",
				causeId: "b5300",
				tail: "：后台命令 b5300 跑完",
			},
			{
				requestId: "relay-answer:5401",
				content: `${SUBAGENT_HEADER}5400 回答了${HEADER_END}\n${SUBAGENT_NOTICE}\n查到了`,
				cause: "subagent",
				causeId: "a5400",
				tail: "：子 agent a5400 回来了",
			},
			{
				requestId: "relay:5402:report",
				content: `${SUBAGENT_HEADER}5400 出错了${HEADER_END}`,
				cause: "subagent",
				causeId: "a5400",
				tail: "：子 agent a5400 回来了",
			},
		];
		for (const item of sent) {
			const submission = await daily.submit(
				{ type: "input", content: item.content, requestId: item.requestId },
				ctx,
			);
			expect((await submission.wait(ctx)).status).toBe("done");
			await daily.waitForIdle(ctx);
		}
		const found = await markers(router);
		expect(found.map((marker) => marker.kind)).toEqual(sent.map(() => "tga.worker-answer"));
		for (const [index, item] of sent.entries()) {
			expect(found[index]).toMatchObject({
				data: { cause: item.cause, causeId: item.causeId },
				model: `［worker #${daily.id}《日常》回答了${item.tail}］`,
			});
		}
	});

	it("Router 派的那句正在回答时开发者直接插一句：各自一轮，各自回报", async () => {
		const { server, script, router, daily } = await setup();
		await say(router, `路由:{"action":"send","id":${daily.id}}\n卡住:w`);
		await vi.waitFor(async () => expect((await server.harness.snapshot(LiveDoc, daily.id, ctx))?.run).toBeDefined());
		const direct = await daily.submit(
			{ type: "input", content: "顺便再查一下", whenBusy: "steer", requestId: "cli-2" },
			ctx,
		);
		script.release("w");
		expect((await direct.wait(ctx)).status).toBe("done");
		await settled(server);
		const found = await markers(router);
		expect(found.map((marker) => [marker.kind, (marker.data as { cause?: string }).cause])).toEqual([
			["tga.worker-answer", "router"],
			["tga.worker-input", undefined],
			["tga.worker-answer", "direct"],
		]);
		expect(found[1]?.model).toBe(`顺便再查一下\n［已发给 worker #${daily.id}《日常》］`);
	});

	it("直接说的一句插在一轮的工具调用之间：并进这一轮，照样写一条直接说的；回答了的起因按最早的那条，是 Router 派的", async () => {
		const { server, script, router, daily } = await setup();
		await say(router, `路由:{"action":"send","id":${daily.id}}\n卡住:w4\n调工具`);
		await vi.waitFor(async () => expect((await server.harness.snapshot(LiveDoc, daily.id, ctx))?.run).toBeDefined());
		const direct = await daily.submit(
			{ type: "input", content: "顺便插一句", whenBusy: "steer", requestId: "cli-4" },
			ctx,
		);
		script.release("w4");
		expect((await direct.wait(ctx)).status).toBe("done");
		await settled(server);
		const found = await markers(router);
		expect(found.map((marker) => [marker.kind, (marker.data as { cause?: string }).cause])).toEqual([
			["tga.worker-input", undefined],
			["tga.worker-answer", "router"],
		]);
		expect(found[0]?.data).toMatchObject({ worker: daily.id, text: "顺便插一句" });
		// 两句在同一轮里：worker 先调工具，再答一次。
		const stops = (await entries(daily)).flatMap((entry) => {
			const message = entry.model?.[0];
			return message?.role === "assistant" ? [message.stopReason] : [];
		});
		expect(stops).toEqual(["toolUse", "stop"]);
	});

	it("子对话的一轮不回报", async () => {
		const { server, router, daily } = await setup();
		const childId = await daily.commit(async (tx) => {
			const anchor = await tx.createTask(anchorTask, null, {
				ownership: { kind: "conversation" },
				background: true,
			});
			const created = await tx.createConversation({ ownership: { kind: "task", taskId: anchor } });
			(await tx.doc(SubagentDoc, created.id)).parent = daily.id;
			return created.id;
		}, ctx);
		const child = await conversationOf(server, childId);
		const submission = await child.submit({ type: "input", content: "子对话里问一句", requestId: "relay:1" }, ctx);
		expect((await submission.wait(ctx)).status).toBe("done");
		await child.waitForIdle(ctx);
		expect(await markers(router)).toEqual([]);
		expect(await reportTasks(server)).toEqual([]);
	});

	it("同一轮重做不写两遍：同样的输入再建一个回报任务（就是重启以后从头重跑），写过的拿回原来的那条", async () => {
		const { server, router, daily } = await setup();
		const submission = await daily.submit({ type: "input", content: "你好", requestId: "cli-3" }, ctx);
		await submission.wait(ctx);
		await daily.waitForIdle(ctx);
		const before = await markers(router);
		expect(before).toHaveLength(2);
		const [done] = await reportTasks(server);
		// 只借它的名字和版本建任务，跑的是后端装上的那个定义。
		const twin = reportTask(() => {
			throw new Error("不会用到");
		});
		const id = await daily.commit(
			(tx) =>
				tx.createTask(twin, done!.input as ReportInput, {
					ownership: { kind: "conversation" },
					background: true,
				}),
			ctx,
		);
		await vi.waitFor(async () => {
			const task = await server.harness.commit((tx) => tx.task(id), ctx);
			expect(task?.state).toMatchObject({ status: "terminal", outcome: { status: "completed" } });
		});
		expect(await markers(router)).toEqual(before);
	});

	it("Router 正在生成时 worker 答完：记号排着，Router 这一轮答完以后放进去，不多开一轮", async () => {
		const { server, script, router, daily } = await setup();
		const asked = await router.submit({ type: "input", content: "卡住路由:g" }, ctx);
		await vi.waitFor(() => expect(script.requests.some((request) => request.who === "router")).toBe(true));
		const submission = await daily.submit({ type: "input", content: "直接问", requestId: "cli-4" }, ctx);
		await submission.wait(ctx);
		await daily.waitForIdle(ctx);
		const inbox = await server.harness.snapshot(InboxDoc, router.id, ctx);
		expect(inbox?.items.map((item) => item.mode)).toEqual(["write", "write"]);
		script.release("g");
		expect((await asked.wait(ctx)).status).toBe("done");
		await router.waitForIdle(ctx);
		expect(await kindsOf(router)).toEqual(["pi.user", "pi.assistant", "tga.worker-input", "tga.worker-answer"]);
		expect(script.requests.filter((request) => request.who === "router")).toHaveLength(1);
	});

	it("Router 在调工具的这一步里 worker 答完：记号排在工具结果后面，这一轮接下来的那次请求看得到，卡片附在记号后面", async () => {
		const { script, router, daily } = await setup();
		const asked = await router.submit({ type: "input", content: '卡住路由:t\n路由:{"action":"list"}' }, ctx);
		await vi.waitFor(() => expect(script.requests.some((request) => request.who === "router")).toBe(true));
		const submission = await daily.submit({ type: "input", content: "直接问", requestId: "cli-5" }, ctx);
		await submission.wait(ctx);
		await daily.waitForIdle(ctx);
		script.release("t");
		expect((await asked.wait(ctx)).status).toBe("done");
		await router.waitForIdle(ctx);
		expect(await kindsOf(router)).toEqual([
			"pi.user",
			"pi.assistant",
			"pi.tool-result",
			"tga.worker-input",
			"tga.worker-answer",
			"pi.assistant",
		]);
		const requests = script.requests.filter((request) => request.who === "router");
		expect(requests).toHaveLength(2);
		const last = requests[1]!.lastUser.replace(STAMP, "");
		expect(last.startsWith(`［worker #${daily.id}《日常》回答了］\n\n${cardHead(1)}\n`)).toBe(true);
	});

	it("Router 上一轮出错、收件箱里排着话时：写入把排着的话一起放进去，Router 开始回答它", async () => {
		const { server, script, router, daily } = await setup();
		const first = await router.submit({ type: "input", content: "卡住路由:e\n路由出错" }, ctx);
		await vi.waitFor(() => expect(script.requests.some((request) => request.who === "router")).toBe(true));
		const second = await router.submit({ type: "input", content: "第二句", whenBusy: "followUp" }, ctx);
		script.release("e");
		expect((await first.wait(ctx)).status).toBe("unanswered");
		await router.waitForIdle(ctx);
		const inbox = await server.harness.snapshot(InboxDoc, router.id, ctx);
		expect(inbox?.items.map((item) => item.mode)).toEqual(["followUp"]);

		// 定时任务引起的一轮，只写一条回答了。
		const content = `${SCHEDULE_HEADER}5200，到点了${HEADER_END}\n该开会了`;
		const submission = await daily.submit({ type: "input", content, requestId: "schedule:5200:1" }, ctx);
		await submission.wait(ctx);
		expect((await second.wait(ctx)).status).toBe("done");
		await router.waitForIdle(ctx);
		const requests = script.requests.filter((request) => request.who === "router");
		expect(requests).toHaveLength(2);
		expect(requests[1]!.lastUser.replace(STAMP, "").startsWith("第二句\n\n")).toBe(true);
		const kinds = await kindsOf(router);
		expect(kinds.indexOf("tga.worker-answer")).toBeLessThan(kinds.lastIndexOf("pi.user"));
	});

	it("Router 派的那句没答成：派活任务往 Router 写一条没答成，worker 不写回答了", async () => {
		const { server, router, daily } = await setup();
		await say(router, `路由:{"action":"send","id":${daily.id}}\n模型出错`);
		await settled(server);
		expect(await markers(router)).toEqual([
			{
				kind: "tga.worker-failed",
				data: { worker: daily.id, title: DAILY_TITLE, reason: "模型请求出错：假模型出错" },
				model: `［worker #${daily.id}《日常》没答成：模型请求出错：假模型出错］`,
			},
		]);
		const [task] = await dispatches(server);
		const write = await server.harness.commit(
			(tx) => tx.submissionByRequest(router.id, `worker-failed:dispatch:${task!.id}`),
			ctx,
		);
		expect(write).toMatchObject({ type: "write", status: "done" });
	});
});

describe("回报的写法", () => {
	it("起因按请求编号的前缀认：后端送消息用的几种前缀都不算直接说的", () => {
		expect(causeOf(undefined)).toBe("direct");
		expect(causeOf("0f3a9c1e-1111-4222-8333-944455556666")).toBe("direct");
		expect(causeOf("dispatch:12")).toBe("router");
		for (const prefix of AUTOMATIC_REQUEST_PREFIXES) expect(causeOf(`${prefix}1`)).not.toBe("direct");
	});

	it("回答超过 2 万字时截掉，末尾写明完整的在哪个对话", () => {
		expect(clippedAnswer("好", 12, "车险")).toBe("好");
		expect(clippedAnswer("字".repeat(TEXT_LIMIT), 12, "车险")).toBe("字".repeat(TEXT_LIMIT));
		expect(clippedAnswer("字".repeat(TEXT_LIMIT + 5), 12, "车险")).toBe(
			`${"字".repeat(TEXT_LIMIT)}\n\n……（回答太长，这里只转了前 ${TEXT_LIMIT} 个字；完整的在 #12《车险》的对话里）`,
		);
	});

	it("找笔记前去掉派活消息末尾的备注和提示，只用开发者的原话", () => {
		// 备注的第一行写明不用向用户复述（C-2 的 6.6），拼和认用的是同一个常量。
		expect(NOTES_HEAD).toBe("（Router 的备注，不是用户说的，不用向用户复述；和用户的话不一致时以用户的话为准）");
		const tail = hint(5140, "#12《车险》");
		expect(withoutDispatchTail(`车险选 B\n\n${tail}`)).toBe("车险选 B");
		expect(withoutDispatchTail(`查机票\n\n${NOTES_HEAD}\n范围：只管机票\n背景：周三去成都\n${tail}`)).toBe("查机票");
		expect(withoutDispatchTail("范围：只管机票")).toBe("范围：只管机票");
		// 只有说明那一行、下面没有栏的不是后端写的：只去掉提示。
		expect(withoutDispatchTail(`原话\n${NOTES_HEAD}\n${tail}`)).toBe(`原话\n${NOTES_HEAD}`);
		// worker 没有标题、标题里也有书名号时照样认。
		expect(withoutDispatchTail(`原话\n\n${hint(5140, "#12")}`)).toBe("原话");
		expect(withoutDispatchTail(`原话\n\n${hint(5140, "#12《《活着》读书笔记》")}`)).toBe("原话");
		// 条目编号、worker 的编号不是数字的，worker 后面跟的不是标题的，没有中间那段的，都不认。
		for (const fake of [
			tail.replace("5140", "x"),
			hint(5140, "#十二《车险》"),
			hint(5140, "#12 车险"),
			tail.replace("；原话在条目 ", "；条目 "),
			hint(5140, "#12").replace("；原话在条目 ", ""),
		]) {
			expect(withoutDispatchTail(`原话\n\n${fake}`)).toBe(`原话\n\n${fake}`);
		}
		expect(userText({ role: "user", content: `车险选 B\n\n${tail}`, timestamp: 0 })).toBe("车险选 B");
		const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
		const blocks = [
			{ type: "text" as const, text: "看看这张图" },
			image,
			{ type: "text" as const, text: `\n\n${tail}` },
		];
		expect(userText({ role: "user", content: blocks, timestamp: 0 })).toBe("看看这张图");
	});

	it("从提示行取出原话在 Router 里的条目编号，认法和去掉提示一样（阶段文档 C-2 的 6.3）", () => {
		const tail = hint(5140, "#12《车险》");
		expect(dispatchOrigin(`车险选 B\n\n${tail}`)).toBe(5140);
		expect(dispatchOrigin(`查机票\n\n${NOTES_HEAD}\n范围：只管机票\n${hint(77, "#12《《活着》读书笔记》")}`)).toBe(
			77,
		);
		expect(dispatchOrigin(tail)).toBe(5140);
		expect(dispatchOrigin("车险选 B")).toBeUndefined();
		// 提示不在最后一行、编号不是数字的，都不认。
		expect(dispatchOrigin(`${tail}\n后面还有话`)).toBeUndefined();
		expect(dispatchOrigin(`原话\n\n${tail.replace("5140", "x")}`)).toBeUndefined();
	});
});

describe("卡片", () => {
	const zone = "Asia/Shanghai";
	const at = (time: string) => Date.parse(`2026-12-15T${time}:00+08:00`);
	const now = at("10:00");
	const base: WorkerStatus = {
		id: 12,
		title: "车险",
		queued: 0,
		subagents: 0,
		commands: 0,
		schedules: 0,
		lastText: "",
	};

	it("第一行：在做（几点开始）、闲着（几点答完，不是当天写日期）、还没有回答过；没答成、排着的、后台的活各一项", () => {
		expect(statusLine({ ...base, lastAnswerAt: at("09:52") }, now, zone)).toBe("#12 车险｜闲着，09:52 答完");
		expect(statusLine({ ...base, lastAnswerAt: Date.parse("2026-12-14T21:05:00+08:00") }, now, zone)).toBe(
			"#12 车险｜闲着，12-14 21:05 答完",
		);
		expect(statusLine({ ...base, runningSince: at("09:58"), lastAnswerAt: at("09:52") }, now, zone)).toBe(
			"#12 车险｜在做，09:58 开始",
		);
		expect(statusLine({ ...base, runningSince: null }, now, zone)).toBe("#12 车险｜在做");
		expect(statusLine(base, now, zone)).toBe("#12 车险｜还没有回答过");
		expect(
			statusLine(
				{
					...base,
					title: "",
					lastAnswerAt: at("09:52"),
					failure: "模型请求出错：boom",
					queued: 2,
					subagents: 1,
					schedules: 3,
				},
				now,
				zone,
			),
		).toBe(
			"#12｜闲着，09:52 答完｜上一轮没答成：模型请求出错：boom｜有 2 条消息排着｜后台：1 个子 agent 在干、3 个定时任务在等",
		);
		expect(statusLine({ ...base, commands: 2 }, now, zone)).toBe("#12 车险｜还没有回答过｜后台：2 条后台命令在跑");
		expect(statusLine({ ...base, queued: 1 }, now, zone)).toBe("#12 车险｜还没有回答过｜有 1 条消息排着");
		// 《日常》在标题后面加标记（9.7）。
		expect(statusLine({ ...base, id: 8, title: "日常", daily: true }, now, zone)).toBe(
			"#8 日常（零碎的话都交给它）｜还没有回答过",
		);
	});

	it("最近的回答：空白合成一个空格；不超过 200 个字写全文，超过时写开头和结尾各 100 个字", () => {
		expect(answerLines("")).toEqual([]);
		expect(answerLines(" 三家\n\n报价 都查到了 ")).toEqual(["  回答：三家 报价 都查到了"]);
		const full = "字".repeat(200);
		expect(answerLines(full)).toEqual([`  回答：${full}`]);
		const long = `${"头".repeat(100)}中${"尾".repeat(100)}`;
		expect(answerLines(long)).toEqual([`  开头：${"头".repeat(100)}……`, `  结尾：……${"尾".repeat(100)}`]);
		expect(
			cardText(
				[
					{ ...base, lastAnswerAt: at("09:52"), lastText: "好" },
					{ ...base, id: 13, title: "出差" },
				],
				now,
				zone,
			),
		).toBe(
			[
				"（以下是现在各 worker 的情况，一共 2 个，后端自动附的，不是用户说的）",
				"#12 车险｜闲着，09:52 答完",
				"  回答：好",
				"#13 出差｜还没有回答过",
			].join("\n"),
		);
		// 没有 worker 时只有第一行，写一共 0 个（C-2 的 6.6）。
		expect(cardText([], now, zone)).toBe("（以下是现在各 worker 的情况，一共 0 个，后端自动附的，不是用户说的）");
	});

	it("经过后端：列出各 worker 现在的情况；同一条用户消息的几次请求附的卡片一样；留底在 router/cards.jsonl", async () => {
		const { server, dataDir, script, router, daily } = await setup();
		// worker 等 Router 这一轮做完再答：不然它的回报可能在 Router 调完工具时排进来，成了下一次请求的最后一条用户消息。
		await say(router, '路由:{"action":"new","title":"车险"}\n查报价\n卡住:c1');
		script.release("c1");
		await settled(server);
		const workerId = Number((await workerResults(router))[0]?.details?.id);
		// 调工具前、调工具后两次请求，卡片是第一次拼的：那时还没有车险。
		const [before, after] = script.requests.filter((request) => request.who === "router");
		expect(after?.lastUser).toBe(before?.lastUser);
		expect(before?.lastUser).toContain(`\n\n${cardHead(1)}\n#${daily.id} 日常（零碎的话都交给它）｜还没有回答过`);
		expect(before?.lastUser).not.toContain("车险｜");

		await say(router, "现在呢");
		const latest = script.requests.filter((request) => request.who === "router").at(-1)!;
		const card = latest.lastUser.split("\n\n").at(-1)!;
		expect(card.split("\n")).toEqual([
			cardHead(2),
			`#${daily.id} 日常（零碎的话都交给它）｜还没有回答过`,
			expect.stringMatching(new RegExp(`^#${workerId} 车险｜闲着，\\d{2}:\\d{2} 答完$`)),
			"  回答：放行了 c1",
		]);

		const lines = (await readFile(join(dataDir, "router", "cards.jsonl"), "utf8")).trimEnd().split("\n");
		const entryIds = await userEntryIds(router);
		expect(lines.map((line) => JSON.parse(line) as { entryId?: number; text: string })).toEqual([
			{ time: expect.any(Number), entryId: entryIds[0], text: before!.lastUser.split("\n\n").slice(-1)[0] },
			{ time: expect.any(Number), entryId: entryIds[1], text: card },
		]);
	});

	it("后端重启以后，同一条用户消息照留底附上，不重拼", async () => {
		const { dataDir, script, server, router } = await setup();
		const submission = await router.submit({ type: "input", content: "卡住路由:k" }, ctx);
		await vi.waitFor(() => expect(script.requests.some((request) => request.text.includes("卡住路由:k"))).toBe(true));
		await server.close();
		// 改掉留底：重启以后附上的是文件里的这一份，说明没有重拼。
		const path = join(dataDir, "router", "cards.jsonl");
		const record = JSON.parse((await readFile(path, "utf8")).trim()) as { text: string };
		await writeFile(path, `${JSON.stringify({ ...record, text: "（改过的卡片）" })}\n`);
		script.release("k");
		const count = script.requests.length;

		const again = await startWith(dataDir, script);
		await vi.waitFor(async () => {
			const record = await (await again.server.harness.submission(submission.id, ctx))?.status(ctx);
			expect(record?.status).toBe("done");
		});
		const resumed = script.requests.slice(count).filter((request) => request.who === "router");
		expect(resumed.length).toBeGreaterThan(0);
		for (const request of resumed) expect(request.lastUser).toMatch(/卡住路由:k\n\n（改过的卡片）$/u);
	});
});

describe("发给 #1 的话", () => {
	it("Router 正忙时再发一句：排队（客户端要求插话也一样），这一轮答完以后单独一轮；后端放消息用的请求编号回 bad_request", async () => {
		const { script, server } = await setup();
		const client = await connect(server.port, server.token);
		await client.request({ type: "watch", conversationId: 1 });
		await client.request({ type: "submit", conversationId: 1, requestId: "r-1", text: "卡住路由:busy" });
		await vi.waitFor(() =>
			expect(script.requests.some((request) => request.text.includes("卡住路由:busy"))).toBe(true),
		);
		await client.request({ type: "submit", conversationId: 1, requestId: "r-2", text: "第二句", whenBusy: "steer" });
		// 客户端要插话，排进收件箱的照样是 followUp。
		await client.waitFor(() => {
			const inbox = client.views.get(1)?.docs["pi.inbox"] as { items?: { mode: string }[] } | undefined;
			return inbox?.items?.length === 1 && inbox.items[0]?.mode === "followUp" ? true : undefined;
		});
		script.release("busy");
		await vi.waitFor(async () => {
			const answers = (await entries(server.root)).filter((entry) => entry.kind === "pi.assistant");
			expect(answers).toHaveLength(2);
		});
		const routerRequests = script.requests.filter((request) => request.who === "router");
		expect(routerRequests.map((request) => request.text.replace(STAMP, "").split("\n")[0])).toEqual([
			"卡住路由:busy",
			"第二句",
		]);

		for (const requestId of ["dispatch:7", "worker-input:8", "worker-answer:9", "worker-failed:dispatch:7"]) {
			expect(
				await client.request({ type: "submit", conversationId: 1, requestId, text: "冒充后端放的消息" }),
			).toMatchObject({ ok: false, error: { code: "bad_request" } });
		}
	});
});
