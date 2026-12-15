import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationView } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { createWorker, type TestClient } from "./fixtures/test-client.ts";
import { startTestServer } from "./fixtures/test-server.ts";
import { answers, entriesOf, inboxIds, isIdle, live, liveText, messageText, userTexts } from "./fixtures/view.ts";

type ModelMessage = { role: string; content: unknown };

// #1 是 Router（阶段文档 C-1），这里测的是对话本身的机制，每个测试都在新建的 worker 里进行。

/** 一个对话的本地视图。 */
function viewOf(client: TestClient, conversationId: number): ConversationView | undefined {
	return client.views.get(conversationId);
}

/** 在一个对话里提交一条消息，返回提交编号。 */
async function submit(client: TestClient, conversationId: number, requestId: string, text: string): Promise<number> {
	const result = await client.request({ type: "submit", conversationId, requestId, text });
	if (!result.ok) throw new Error(`提交失败：${result.error.message}`);
	return (result.value as { submissionId: number }).submissionId;
}

/** 等到对话空闲，并且已经有 count 条回答。 */
function waitForAnswers(client: TestClient, conversationId: number, count: number): Promise<true> {
	return client.waitFor(() => {
		const view = viewOf(client, conversationId);
		return answers(view).length === count && isIdle(view) ? true : undefined;
	});
}

/** 发给模型的用户消息开头的时间标记。 */
const STAMP = /^\[\d{4}-\d{2}-\d{2} 周[一二三四五六日] \d{2}:\d{2} [+-]\d{2}:\d{2}\] /;

/**
 * 发给模型的对话内容：用户消息和回答的角色、文字，用户消息去掉开头的时间标记。
 * 系统消息（工具清单、系统提示）和时间标记另有测试，这里不比较。
 */
function dialogue(messages: readonly ModelMessage[]): [string, string][] {
	return messages
		.filter((message) => message.role !== "system")
		.map((message) => {
			const text = messageText(message);
			return [message.role, message.role === "user" ? text.replace(STAMP, "") : text];
		});
}

/** 发给模型的一次请求是不是 pi-durable 的压缩摘要请求。 */
function isSummaryRequest(messages: readonly ModelMessage[]): boolean {
	const first = messages[0];
	return (
		first?.role === "system" &&
		typeof first.content === "string" &&
		first.content.startsWith("You are a context summarization assistant")
	);
}

describe("连续对话", () => {
	it("能收到流式增量并得到完整回答；第二轮发给模型的上下文里包含第一轮的内容", async () => {
		const { faux, connect } = await startTestServer({ tokensPerSecond: 200 });
		const first = "这是第一轮的回答，会一点一点地出来。".repeat(20);
		let secondRequest: readonly ModelMessage[] = [];
		faux.setResponses([
			fauxAssistantMessage(first),
			(context) => {
				secondRequest = context.messages;
				return fauxAssistantMessage("这是第二轮的回答");
			},
		]);
		const client = await connect();
		const worker = await createWorker(client);
		await client.request({ type: "watch", conversationId: worker });

		await submit(client, worker, "r-1", "第一个问题");
		const partials = new Set<string>();
		await client.waitFor(() => {
			const view = viewOf(client, worker);
			const text = liveText(view);
			if (text !== "") partials.add(text);
			return answers(view).length === 1 && isIdle(view) ? true : undefined;
		});
		// 完整的回答出来之前，看到过还没生成完的部分。
		expect([...partials].some((text) => text.length < first.length && first.startsWith(text))).toBe(true);
		expect(answers(viewOf(client, worker))).toEqual([{ text: first, stopReason: "stop" }]);

		await submit(client, worker, "r-2", "第二个问题");
		await waitForAnswers(client, worker, 2);
		expect(dialogue(secondRequest)).toEqual([
			["user", "第一个问题"],
			["assistant", first],
			["user", "第二个问题"],
		]);
		expect(answers(viewOf(client, worker)).map((answer) => answer.text)).toEqual([first, "这是第二轮的回答"]);
	});
});

describe("去重", () => {
	it("同一个 requestId 提交两次，对话里只有一条用户消息，两次的 submissionId 相同", async () => {
		const { faux, connect } = await startTestServer();
		faux.setResponses([fauxAssistantMessage("好的")]);
		const client = await connect();
		const worker = await createWorker(client);
		await client.request({ type: "watch", conversationId: worker });

		// 两次同时发出。
		const [a, b] = await Promise.all([
			submit(client, worker, "r-same", "这条消息只该出现一次"),
			submit(client, worker, "r-same", "这条消息只该出现一次"),
		]);
		expect(b).toBe(a);
		await waitForAnswers(client, worker, 1);
		// 回答完之后再发一次，仍是同一个提交，也不会开始新的回答。
		expect(await submit(client, worker, "r-same", "这条消息只该出现一次")).toBe(a);

		const page = await client.request({ type: "entries", conversationId: worker, query: {}, limit: 50 });
		const kinds = (page as { value: { items: { kind: string }[] } }).value.items.map((entry) => entry.kind);
		expect(kinds.filter((kind) => kind === "pi.user")).toHaveLength(1);
		expect(kinds.filter((kind) => kind === "pi.assistant")).toHaveLength(1);
		expect(userTexts(viewOf(client, worker))).toEqual(["这条消息只该出现一次"]);
	});
});

describe("忙时与中止", () => {
	// 这里的回答不调用工具，回答结束是唯一的衔接点。pi-durable 在这里先结算当前 run 的输入，再用排队的消息开始下一个 run，
	// 两件事在同一次提交里完成，所以对话中间不会空闲（pi-durable 规范 spec.md 的 final boundary）。
	// C-1 起 worker 答完以后还要跑回报任务（afterRun）：这段时间 run 还在，输入已经结算、是空的，回报做完才开始下一个 run。
	it("回答过程中再发一条：先进收件箱，当前回答结束后紧接着得到回答，中间对话不空闲", async () => {
		const { faux, connect } = await startTestServer({ tokensPerSecond: 100 });
		const first = "这是第一条消息的回答。".repeat(30);
		let secondRequest: readonly ModelMessage[] = [];
		faux.setResponses([
			fauxAssistantMessage(first),
			(context) => {
				secondRequest = context.messages;
				return fauxAssistantMessage("这是第二条消息的回答");
			},
		]);
		const client = await connect();
		const worker = await createWorker(client);
		await client.request({ type: "watch", conversationId: worker });

		// 从现在起记下看到过的收件箱、各个 run 的输入，以及第一条回答完之后有没有空闲过。
		const queued = new Set<number>();
		const runInputs: string[] = [];
		let idleBetween = false;
		const done = client.waitFor(() => {
			const view = viewOf(client, worker);
			for (const id of inboxIds(view)) queued.add(id);
			const run = live(view).run;
			const inputs = JSON.stringify(run?.inputs);
			if (run !== undefined && runInputs.at(-1) !== inputs) runInputs.push(inputs);
			if (answers(view).length === 1 && isIdle(view)) idleBetween = true;
			return answers(view).length === 2 && isIdle(view) ? true : undefined;
		});

		const a = await submit(client, worker, "r-a", "第一条消息");
		await client.waitFor(() => (liveText(viewOf(client, worker)) !== "" ? true : undefined));
		const b = await submit(client, worker, "r-b", "第二条消息");
		await done;

		expect(queued.has(b)).toBe(true);
		expect(runInputs).toEqual([JSON.stringify([a]), "[]", JSON.stringify([b]), "[]"]);
		expect(idleBetween).toBe(false);
		expect(answers(viewOf(client, worker)).map((answer) => answer.text)).toEqual([first, "这是第二条消息的回答"]);
		expect(dialogue(secondRequest)).toEqual([
			["user", "第一条消息"],
			["assistant", first],
			["user", "第二条消息"],
		]);
	});

	it("回答过程中中止：对话回到空闲，已生成的部分保留为一条被中断的回答", async () => {
		const { faux, connect } = await startTestServer({ tokensPerSecond: 50 });
		const long = "这段回答很长，会在中途被打断。".repeat(40);
		faux.setResponses([fauxAssistantMessage(long)]);
		const client = await connect();
		const worker = await createWorker(client);
		await client.request({ type: "watch", conversationId: worker });

		await submit(client, worker, "r-1", "请说一段很长的话");
		await client.waitFor(() => (liveText(viewOf(client, worker)) !== "" ? true : undefined));
		expect(await client.request({ type: "abort", conversationId: worker })).toMatchObject({ ok: true, value: null });

		await waitForAnswers(client, worker, 1);
		const [aborted] = answers(viewOf(client, worker));
		expect(aborted!.stopReason).toBe("aborted");
		expect(aborted!.text.length).toBeGreaterThan(0);
		expect(aborted!.text.length).toBeLessThan(long.length);
		expect(long.startsWith(aborted!.text)).toBe(true);
	});
});

describe("压缩", () => {
	it("上下文窗口很小时自动压缩，压缩后对话能继续", async () => {
		// pi-durable 默认保留最近约 2 万 token，所以历史要超过这个量才有可压缩的部分。
		const { faux, connect } = await startTestServer({ contextWindow: 30_000 });
		let summaries = 0;
		faux.setResponses(
			Array.from({ length: 20 }, () => (context: { messages: readonly ModelMessage[] }) => {
				if (!isSummaryRequest(context.messages)) return fauxAssistantMessage("收到");
				summaries++;
				return fauxAssistantMessage("摘要：用户发了几条很长的消息。");
			}),
		);
		const client = await connect();
		const worker = await createWorker(client);
		await client.request({ type: "watch", conversationId: worker });

		// 每条约 1 万 token（假模型按 4 个字符算 1 个 token），发到出现压缩为止。
		const long = "这是一条很长的消息。".repeat(4200);
		let turns = 0;
		while (entriesOf(viewOf(client, worker), "pi.compaction").length === 0 && turns < 6) {
			turns++;
			await submit(client, worker, `r-${turns}`, `第 ${turns} 条：${long}`);
			await waitForAnswers(client, worker, turns);
		}
		expect(entriesOf(viewOf(client, worker), "pi.compaction").length).toBeGreaterThan(0);
		expect(summaries).toBeGreaterThan(0);

		await submit(client, worker, "r-after", "压缩之后还能接着聊吗？");
		await waitForAnswers(client, worker, turns + 1);
		expect(answers(viewOf(client, worker)).at(-1)).toEqual({ text: "收到", stopReason: "stop" });
	}, 30_000);
});
