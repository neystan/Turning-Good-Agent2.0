// usage 请求（阶段文档 B-8 的 6.2）经过后端的测试：假模型按提示估算 token 数，费用都是 0。
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { UsageState } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import type { Result } from "../src/protocol/messages.ts";
import type { TestClient } from "./fixtures/test-client.ts";
import { startTestServer } from "./fixtures/test-server.ts";
import { answers, isIdle } from "./fixtures/view.ts";

/** 回应成功时的 value；失败时抛出，带上错误码和原因。 */
function okValue<T>(result: Result): T {
	if (!result.ok) throw new Error(`请求失败：${result.error.code} ${result.error.message}`);
	return result.value as T;
}

/** 开始看一个对话，在里面发一条消息，等到它有 count 条回答并且空闲。 */
async function ask(client: TestClient, conversationId: number, text: string, count: number): Promise<void> {
	if (!client.views.has(conversationId)) okValue(await client.request({ type: "watch", conversationId }));
	okValue(await client.request({ type: "submit", conversationId, requestId: `r-${conversationId}-${count}`, text }));
	await client.waitFor(() => {
		const view = client.views.get(conversationId);
		return answers(view).length === count && isIdle(view) ? true : undefined;
	});
}

/** 对话视图里的用量账本。 */
function ledgerOf(client: TestClient, conversationId: number): UsageState {
	return client.views.get(conversationId)?.docs["pi.usage"] as UsageState;
}

describe("usage 请求", () => {
	it("回所有对话的用量合计：等于各对话的账本加起来；还没有用量时是空的；只读，不改账本", async () => {
		const { faux, connect } = await startTestServer();
		const client = await connect();
		expect(okValue(await client.request({ type: "usage" }))).toEqual({ models: {}, tools: {} });

		faux.setResponses([fauxAssistantMessage("第一个回答"), fauxAssistantMessage("第二个回答")]);
		await ask(client, 1, "你好", 1);
		const second = okValue<{ conversationId: number }>(await client.request({ type: "create", modelFrom: 1 }));
		await ask(client, second.conversationId, "换个对话再问一次，问得长一点", 1);

		const total = okValue<UsageState>(await client.request({ type: "usage" }));
		const first = ledgerOf(client, 1).models["faux/faux-1"];
		const other = ledgerOf(client, second.conversationId).models["faux/faux-1"];
		if (first === undefined || other === undefined) throw new Error("对话的账本里没有 faux/faux-1");
		expect(first.input + first.cacheRead + first.cacheWrite).toBeGreaterThan(0);
		expect(Object.keys(total.models)).toEqual(["faux/faux-1"]);
		expect(total.models["faux/faux-1"]).toMatchObject({
			input: first.input + other.input,
			output: first.output + other.output,
			cacheRead: first.cacheRead + other.cacheRead,
			cacheWrite: first.cacheWrite + other.cacheWrite,
			totalTokens: first.totalTokens + other.totalTokens,
			cost: { total: 0 },
		});
		expect(total.tools).toEqual({});
		// 再问一次，结果一样：读取不写任何东西。
		expect(okValue(await client.request({ type: "usage" }))).toEqual(total);
		await client.close();
	});
});
