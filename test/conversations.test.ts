import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { describe, expect, it, onTestFinished } from "vitest";
import type { ConversationSummary, Result } from "../src/protocol/messages.ts";
import { titleOf } from "../src/server/conversations.ts";
import { dispatchContent } from "../src/server/router/dispatch.ts";
import { WorkerDoc } from "../src/server/router/worker.ts";
import { type Server, startServer } from "../src/server/serve.ts";
import { fauxModels } from "./fixtures/faux-models.ts";
import { connect, type TestClient } from "./fixtures/test-client.ts";
import { startTestServer } from "./fixtures/test-server.ts";
import { answers, isIdle, liveText } from "./fixtures/view.ts";

/** 回应成功时的 value；失败时抛出，带上错误码和原因。 */
function okValue<T>(result: Result): T {
	if (!result.ok) throw new Error(`请求失败：${result.error.code} ${result.error.message}`);
	return result.value as T;
}

/** 新建一个对话，沿用 modelFrom 的模型，返回新对话的编号。 */
async function create(client: TestClient, modelFrom: number): Promise<number> {
	return okValue<{ conversationId: number }>(await client.request({ type: "create", modelFrom })).conversationId;
}

/** 列出所有对话。 */
async function list(client: TestClient): Promise<ConversationSummary[]> {
	return okValue<{ items: ConversationSummary[] }>(await client.request({ type: "list" })).items;
}

/** 开始看一个对话。 */
async function watch(client: TestClient, conversationId: number): Promise<void> {
	okValue(await client.request({ type: "watch", conversationId }));
}

/** 在一个已经在看的对话里发一条消息，等到它有 count 条回答并且空闲。 */
async function ask(client: TestClient, conversationId: number, text: string, count: number): Promise<void> {
	okValue(await client.request({ type: "submit", conversationId, requestId: `r-${conversationId}-${count}`, text }));
	await client.waitFor(() => {
		const view = client.views.get(conversationId);
		return answers(view).length === count && isIdle(view) ? true : undefined;
	});
}

describe("create", () => {
	it("新对话沿用来源对话当前的模型（不是默认模型），回新对话的编号；来源不存在时回 not_found", async () => {
		// 先用 faux-2 作默认模型启动一次，根对话就一直用 faux-2；再把默认模型换成 faux-1 重新启动。
		const dataDir = await mkdtemp(join(tmpdir(), "tga-create-"));
		let server: Server | undefined;
		onTestFinished(async () => {
			await server?.close();
			await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
		});
		const first = await startServer({ dataDir, port: 0, models: fauxModels({ defaultModel: "faux-2" }) });
		await first.close();
		const setup = fauxModels({ defaultModel: "faux-1" });
		setup.faux.setResponses([fauxAssistantMessage("新对话里的回答")]);
		server = await startServer({ dataDir, port: 0, models: setup });
		const client = await connect(server.port, server.token);

		const id = await create(client, 1);
		expect(id).toBeGreaterThan(1);
		await watch(client, id);
		const view = await client.waitFor(() => client.views.get(id));
		expect(view.docs["pi.agent"]).toMatchObject({ model: { provider: "faux", modelId: "faux-2" } });
		// 新对话能正常对话。
		await ask(client, id, "你好", 1);
		expect(answers(client.views.get(id))).toEqual([{ text: "新对话里的回答", stopReason: "stop" }]);

		// 编号只增不减。
		expect(await create(client, id)).toBeGreaterThan(id);
		expect(await client.request({ type: "create", modelFrom: 999_999 })).toMatchObject({
			ok: false,
			error: { code: "not_found", message: "没有编号为 999999 的对话" },
		});
	});
});

describe("list", () => {
	it("每项有标题、最近活动时间和是否在回答；最近有消息的在前，新建的空对话排在消息更早的对话前面", async () => {
		// 假模型的回答在 fauxAssistantMessage() 时就记下了时间，所以开始时间要在预设回答之前取。
		const start = Date.now();
		const { server, faux, connect } = await startTestServer();
		faux.setResponses([fauxAssistantMessage("答一"), fauxAssistantMessage("答二")]);
		const client = await connect();

		// 顺序：second 里先有消息，然后新建 empty，最后 #1 里有消息。
		const second = await create(client, 1);
		await watch(client, second);
		await ask(client, second, "  第二个\n对话   的问题 ", 1);
		const empty = await create(client, 1);
		await watch(client, 1);
		await ask(client, 1, "第一个对话的问题", 1);

		const items = await list(client);
		// 《日常》是后端启动时建的，还没有消息，按对话编号排在最后。
		expect(items.map((item) => item.conversationId)).toEqual([1, empty, second, server.daily.id]);
		// 标题（C-1 的 6.8）：#1 写 Router；Router 起过标题的 worker（《日常》）用它，/new 建的用第一句的开头。
		expect(items[0]).toMatchObject({ conversationId: 1, title: "Router", busy: false });
		expect(items[1]).toEqual({ conversationId: empty, title: "", busy: false });
		expect(items[2]).toMatchObject({ conversationId: second, title: "第二个 对话 的问题", busy: false });
		expect(items[3]).toEqual({ conversationId: server.daily.id, title: "日常", busy: false });
		for (const item of [items[0], items[2]]) {
			expect(item?.lastActivity).toBeGreaterThanOrEqual(start);
			expect(item?.lastActivity).toBeLessThanOrEqual(Date.now());
		}

		// Router 给 /new 建的 worker 起了标题（工具 worker 的 send 改名时这样写）：改用这个标题。
		await server.harness.commit(async (tx) => {
			(await tx.doc(WorkerDoc, second as ConversationId)).title = "出差";
		}, BACKGROUND_CONTEXT);
		expect((await list(client)).find((item) => item.conversationId === second)?.title).toBe("出差");
	});

	it("正在回答的对话标为回答中，别的对话不受影响；中止后不再是", async () => {
		const { faux, connect } = await startTestServer({ tokensPerSecond: 20 });
		faux.setResponses([fauxAssistantMessage("慢慢地回答。".repeat(100))]);
		const client = await connect();
		const other = await create(client, 1);
		await watch(client, 1);
		okValue(await client.request({ type: "submit", conversationId: 1, requestId: "r-1", text: "说点长的" }));
		await client.waitFor(() => (liveText(client.views.get(1)) !== "" ? true : undefined));

		const during = await list(client);
		expect(during.find((item) => item.conversationId === 1)?.busy).toBe(true);
		expect(during.find((item) => item.conversationId === other)?.busy).toBe(false);

		okValue(await client.request({ type: "abort", conversationId: 1 }));
		expect((await list(client)).map((item) => item.busy)).toEqual([false, false, false]);
	});

	it("只读不写：列出前后，存储的提交序号和编号计数器都不变", async () => {
		const { faux, connect, dataDir } = await startTestServer();
		faux.setResponses([fauxAssistantMessage("好的")]);
		const client = await connect();
		await create(client, 1);
		await watch(client, 1);
		await ask(client, 1, "你好", 1);

		const db = new DatabaseSync(join(dataDir, "tga.db"), { readOnly: true });
		onTestFinished(() => db.close());
		const counters = () => db.prepare("SELECT next_id, next_seq FROM durable_metadata").get();
		// 回答过程中的进度写入最多推迟 1 秒才落盘，先等它们都落定，确认没有别的写入。
		const settled = counters();
		await sleep(1100);
		expect(counters()).toEqual(settled);

		// #1、新建的一个和《日常》。
		expect(await list(client)).toHaveLength(3);
		await list(client);
		expect(counters()).toEqual(settled);
	});
});

describe("titleOf", () => {
	it("连续的空白合成一个空格，去掉首尾空白；图片记作[图片]", () => {
		expect(titleOf(" 第一行\n\n第二行\t　第三行 ")).toBe("第一行 第二行 第三行");
		expect(
			titleOf([
				{ type: "text", text: "看这张图" },
				{ type: "image", data: "aGk=", mimeType: "image/png" },
				{ type: "text", text: " 是什么？" },
			]),
		).toBe("看这张图[图片] 是什么？");
		expect(titleOf("   ")).toBe("");
	});

	it("超过 50 个字时截成 50 个字并加…，按字符截，不截断表情", () => {
		expect(titleOf("一二三四五六七八九十".repeat(5))).toBe("一二三四五六七八九十".repeat(5));
		expect(titleOf("一二三四五六七八九十".repeat(6))).toBe(`${"一二三四五六七八九十".repeat(5)}…`);
		expect(titleOf("😀".repeat(51))).toBe(`${"😀".repeat(50)}…`);
	});

	it("Router 派来的消息去掉末尾的备注和提示，只用开发者的原话（阶段文档 C-2 的 6.2）", () => {
		const recipient = { id: 12, title: "车险" };
		const text = dispatchContent([{ entryId: 5140, content: "车险选 B" }], { scope: "只管车险" }, recipient);
		expect(titleOf(text)).toBe("车险选 B");
		const image = { type: "image" as const, data: "aGk=", mimeType: "image/png" };
		const blocks = dispatchContent(
			[{ entryId: 5140, content: [image, { type: "text", text: "这张图" }] }],
			{},
			recipient,
		);
		expect(titleOf(blocks)).toBe("[图片]这张图");
		expect(titleOf(dispatchContent([{ entryId: 5140, content: [image] }], {}, recipient))).toBe("[图片]");
	});
});
