// web_fetch 提取正文时抛出了别的异常（比如解析库的内部错误）：当作没有提取到正文，改用 Jina Reader，后端日志记一行。
// 用 vi.mock 让提取函数一直抛错，单独放一个文件，不影响其他测试。
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import { createWebFetchTool } from "../src/server/web/web-fetch.ts";
import { startFakeSite, webOptions } from "./fixtures/fake-site.ts";
import { startTestServer } from "./fixtures/test-server.ts";
import { answers, isIdle } from "./fixtures/view.ts";

vi.mock("../src/server/web/extract.ts", () => ({
	extractArticle: () => {
		throw new RangeError("解析库内部出错（测试）");
	},
}));

describe("web_fetch 提取正文时出错", () => {
	it("改用 Jina Reader；日志记一行，写任务编号和错误，不写网址", async () => {
		const site = await startFakeSite();
		const logs: string[] = [];
		const tool = createWebFetchTool(webOptions(site), (line) => logs.push(line));
		const url = `${site.base}/article`;
		const api = { taskId: 7, env: undefined } as unknown as ToolExecutionApi;
		const result = await tool.execute({ url }, api, BACKGROUND_CONTEXT);
		expect(result.details).toEqual({ url, title: "Jina 读到的标题", via: "jina", truncated: false });
		expect(site.requests.at(-1)).toBe(`/jina/${url}`);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toMatch(/^web_fetch（任务 7）提取正文出错，改用 Jina Reader：RangeError: 解析库内部出错（测试）/);
		expect(logs[0]).not.toContain(site.base);
	});

	it("经过后端：假模型调用 web_fetch，这一行写进后端的日志", async () => {
		const site = await startFakeSite();
		const { faux, connect, logs } = await startTestServer({ web: { fetch: webOptions(site) } });
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("web_fetch", { url: `${site.base}/article` })], { stopReason: "toolUse" }),
			fauxAssistantMessage("读完了"),
		]);
		const client = await connect();
		await client.request({ type: "watch", conversationId: 1 });
		await client.request({ type: "submit", conversationId: 1, requestId: "r-1", text: "读网页" });
		await client.waitFor(() => {
			const view = client.views.get(1);
			return isIdle(view) && answers(view).at(-1)?.text === "读完了" ? true : undefined;
		});
		expect(logs.filter((line) => line.includes("提取正文出错，改用 Jina Reader"))).toHaveLength(1);
		expect(site.requests).toContain(`/jina/${site.base}/article`);
	}, 20_000);
});
