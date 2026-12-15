// web_fetch 的正文提取在单独的线程里执行（DECISIONS 2026-12-08）：线程里出错或超时都改用 Jina Reader，后端日志记一行；
// 提取卡住时主线程照常运行，别的网页照常提取，中止马上生效。卡住用假网站的 /deep：Readability 处理它要十几秒。
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import { createWebFetchTool, type WebFetchOptions } from "../src/server/web/web-fetch.ts";
import { type FakeSite, startFakeSite, webOptions } from "./fixtures/fake-site.ts";
import { createWorker } from "./fixtures/test-client.ts";
import { startTestServer } from "./fixtures/test-server.ts";
import { answers, isIdle } from "./fixtures/view.ts";

/** 线程里一定抛错的测试入口。 */
const THROWING_THREAD = new URL("./fixtures/throwing-extract-thread.ts", import.meta.url).href;

/** 直接调用 web_fetch，不经过模型和 Harness：任务编号 7，没有执行环境，日志记进 logs。 */
async function webFetch(site: FakeSite, path: string, logs: string[], web: WebFetchOptions = {}, signal?: AbortSignal) {
	const tool = createWebFetchTool(webOptions(site, web), (line) => logs.push(line));
	const api = { taskId: 7, env: undefined } as unknown as ToolExecutionApi;
	const context = signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(signal, BACKGROUND_CONTEXT);
	return tool.execute({ url: `${site.base}${path}` }, api, context);
}

/** 假网站收到的 Jina 请求。 */
function jinaRequests(site: FakeSite): string[] {
	return site.requests.filter((path) => path.startsWith("/jina/"));
}

describe("web_fetch 在线程里提取正文时出错", () => {
	it("改用 Jina Reader；日志记一行，写任务编号和错误，不写网址", async () => {
		const site = await startFakeSite();
		const logs: string[] = [];
		const result = await webFetch(site, "/article", logs, { extractThread: THROWING_THREAD });
		const url = `${site.base}/article`;
		expect(result.details).toEqual({ url, title: "Jina 读到的标题", via: "jina", truncated: false });
		expect(site.requests.at(-1)).toBe(`/jina/${url}`);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toMatch(/^web_fetch（任务 7）提取正文出错，改用 Jina Reader：RangeError: 解析库内部出错（测试）/);
		expect(logs[0]).not.toContain(site.base);
	});

	it("经过后端：假模型调用 web_fetch，这一行写进后端的日志", async () => {
		const site = await startFakeSite();
		const fetch = webOptions(site, { extractThread: THROWING_THREAD });
		const { faux, connect, logs } = await startTestServer({ web: { fetch } });
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("web_fetch", { url: `${site.base}/article` })], { stopReason: "toolUse" }),
			fauxAssistantMessage("读完了"),
		]);
		const client = await connect();
		const worker = await createWorker(client);
		await client.request({ type: "watch", conversationId: worker });
		await client.request({ type: "submit", conversationId: worker, requestId: "r-1", text: "读网页" });
		await client.waitFor(() => {
			const view = client.views.get(worker);
			return isIdle(view) && answers(view).at(-1)?.text === "读完了" ? true : undefined;
		});
		expect(logs.filter((line) => line.includes("提取正文出错，改用 Jina Reader"))).toHaveLength(1);
		expect(site.requests).toContain(`/jina/${site.base}/article`);
	}, 20_000);
});

describe("web_fetch 的正文提取卡住", () => {
	it("超时：结束线程，改用 Jina Reader，日志记一行；这期间主线程照常运行；之后的网页照常自己提取", async () => {
		const site = await startFakeSite();
		const logs: string[] = [];
		// 先让线程池开好线程，超时算的是提取本身。
		await webFetch(site, "/article", logs);
		let ticks = 0;
		const timer = setInterval(() => ticks++, 10);
		const started = Date.now();
		// 带上一个没触发的中止信号，和经过 Harness 时一样：它和超时合起来以后，超时照样生效。
		const result = await webFetch(site, "/deep", logs, { extractTimeoutMs: 300 }, new AbortController().signal);
		clearInterval(timer);
		const url = `${site.base}/deep`;
		expect(result.details).toEqual({ url, title: "Jina 读到的标题", via: "jina", truncated: false });
		expect(site.requests.at(-1)).toBe(`/jina/${url}`);
		expect(logs).toEqual(["web_fetch（任务 7）提取正文超过 0.3 秒，改用 Jina Reader"]);
		expect(Date.now() - started).toBeLessThan(3_000);
		// 每 10 毫秒一次的计时器照常触发；提取在主线程上时，它要等十几秒的提取跑完。
		expect(ticks).toBeGreaterThanOrEqual(10);

		const after = await webFetch(site, "/article", logs);
		expect(after.details).toMatchObject({ via: "direct" });
		expect(logs).toHaveLength(1);
	});

	it("一个网页卡住时，另一个网页照常自己提取；中止卡住的那次：马上结束，出错说明只写已中止，不改用 Jina", async () => {
		const site = await startFakeSite();
		const logs: string[] = [];
		await webFetch(site, "/article", logs);
		const controller = new AbortController();
		const stuck = webFetch(site, "/deep", logs, {}, controller.signal);
		await vi.waitFor(() => expect(site.requests).toContain("/deep"));
		// 等下载完、提取开始。
		await sleep(200);

		const other = await webFetch(site, "/article", logs);
		expect(other.details).toMatchObject({ via: "direct" });

		const started = Date.now();
		controller.abort();
		await expect(stuck).rejects.toMatchObject({ message: "已中止" });
		expect(Date.now() - started).toBeLessThan(1_000);
		expect(jinaRequests(site)).toEqual([]);
		expect(logs).toEqual([]);
	});

	it("经过后端：提取卡住时，后端照常回应别的请求；中止以后这次 run 马上结束，不改用 Jina", async () => {
		const site = await startFakeSite();
		const fetch = webOptions(site, { extractTimeoutMs: 60_000 });
		const { faux, connect } = await startTestServer({ web: { fetch } });
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("web_fetch", { url: `${site.base}/deep` })], { stopReason: "toolUse" }),
			fauxAssistantMessage("读完了"),
		]);
		const client = await connect();
		const worker = await createWorker(client);
		await client.request({ type: "watch", conversationId: worker });
		const submitted = Date.now();
		await client.request({ type: "submit", conversationId: worker, requestId: "r-1", text: "读网页" });
		await vi.waitFor(() => expect(site.requests).toContain("/deep"));
		// 等下载完、线程开好（第一次约 0.3 秒）、提取开始。
		await sleep(500);

		const asked = Date.now();
		expect(await client.request({ type: "list" })).toMatchObject({ ok: true });
		expect(Date.now() - asked).toBeLessThan(1_000);
		expect(await client.request({ type: "abort", conversationId: worker })).toMatchObject({ ok: true });
		await client.waitFor(() => (isIdle(client.views.get(worker)) ? true : undefined));
		// 提取在主线程上时，十几秒的提取跑完才轮到上面的请求，这次 run 也会读完网页、正常结束。
		expect(Date.now() - submitted).toBeLessThan(5_000);
		expect(answers(client.views.get(worker)).map((answer) => answer.text)).not.toContain("读完了");
		expect(jinaRequests(site)).toEqual([]);
	}, 20_000);
});
