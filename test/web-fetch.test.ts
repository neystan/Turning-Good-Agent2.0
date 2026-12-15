import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { EntryRecord, ToolExecutionApi, ToolExecutionResult } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { Result } from "../src/protocol/messages.ts";
import { EXTERNAL_CONTENT_NOTICE, markExternal } from "../src/server/extension.ts";
import { checkUrl, isBlockedAddress } from "../src/server/web/address.ts";
import { clip } from "../src/server/web/clip.ts";
import { createWebFetchTool, type WebFetchOptions } from "../src/server/web/web-fetch.ts";
import {
	type FakeSite,
	GBK_TEXT,
	INJECTED,
	LONG_TEXT,
	startFakeSite,
	TEST_RESOLVER,
	TEST_RULE,
	UNTAGGED_TEXT,
	WIDE_TEXT,
	webOptions,
} from "./fixtures/fake-site.ts";
import { createWorker } from "./fixtures/test-client.ts";
import { startTestServer } from "./fixtures/test-server.ts";
import { answers, entriesOf, isIdle } from "./fixtures/view.ts";

/** 直接调用 web_fetch 时的选项：改测试参数、不给执行环境、带上中止信号。 */
type FetchOptions = { web?: WebFetchOptions; withoutEnv?: boolean; signal?: AbortSignal };

/**
 * 直接调用 web_fetch，不经过模型和 Harness：任务编号 7，执行环境的工作文件夹是一个临时目录（测试结束时删除）。
 * 返回结果、结果的文字和工作文件夹。
 */
async function webFetch(site: FakeSite, url: string, options: FetchOptions = {}) {
	const cwd = await mkdtemp(join(tmpdir(), "tga-web-"));
	onTestFinished(() => rm(cwd, { recursive: true, force: true, maxRetries: 3 }));
	const tool = createWebFetchTool(webOptions(site, options.web));
	const env = options.withoutEnv ? undefined : new NodeExecutionEnv({ cwd });
	const api = { taskId: 7, env } as unknown as ToolExecutionApi;
	const context =
		options.signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(options.signal, BACKGROUND_CONTEXT);
	const result = await tool.execute({ url }, api, context);
	return { result, text: textOf(result), cwd };
}

/** 结果里第一段文字。 */
function textOf(result: ToolExecutionResult): string {
	const [first] = result.output ?? [];
	return first?.type === "text" ? first.text : "";
}

/** 假网站收到的 Jina 请求。 */
function jinaRequests(site: FakeSite): string[] {
	return site.requests.filter((path) => path.startsWith("/jina/"));
}

describe("网址和地址规则", () => {
	it("表里各类网段都被拦下，IPv4 映射地址按 IPv4 判断；198.18.0.0/15 和公网地址放行", () => {
		const blocked = [
			"127.0.0.1",
			"127.255.255.254",
			"0.0.0.0",
			"10.1.2.3",
			"172.16.0.1",
			"172.31.255.255",
			"192.168.1.1",
			"100.64.0.1",
			"169.254.169.254",
			"192.0.0.1",
			"192.0.2.1",
			"198.51.100.1",
			"203.0.113.1",
			"240.0.0.1",
			"255.255.255.255",
			"224.0.0.1",
			"::1",
			"::",
			"fd12::1",
			"fe80::1",
			"2001:db8::1",
			"100::1",
			"64:ff9b:1::1",
			"ff02::1",
			"::ffff:127.0.0.1",
			"::ffff:7f00:1",
			"::ffff:10.0.0.1",
			"不是 IP",
		];
		for (const address of blocked) expect(isBlockedAddress(address), address).toBe(true);
		for (const address of [
			"198.18.0.1",
			"198.19.255.254",
			"8.8.8.8",
			"172.32.0.1",
			"2606:4700::1",
			"::ffff:8.8.8.8",
		]) {
			expect(isBlockedAddress(address), address).toBe(false);
		}
	});

	it("网址规则：非 http、https，带用户名或密码，本机，不带点的主机名，内网 IP 都被拒绝；# 后面的部分去掉", () => {
		const rejected: [url: string, message: string][] = [
			["不是网址", "网址无效"],
			["ftp://example.com/", "只允许 http 和 https 网址"],
			["file:///etc/passwd", "只允许 http 和 https 网址"],
			["http://user:pw@example.com/", "网址里不能带用户名和密码"],
			["http://:pw@example.com/", "网址里不能带用户名和密码"],
			["http://localhost:7420/", "不允许访问本机"],
			["http://a.localhost/", "不允许访问本机"],
			["http://LOCALHOST./", "不允许访问本机"],
			["http://nas/", "不允许访问内网主机名"],
			["http://nas./", "不允许访问内网主机名"],
			["http://2130706433/", "不允许访问内网地址 127.0.0.1"],
			["http://0x7f.1/", "不允许访问内网地址 127.0.0.1"],
			["http://192.168.1.1/", "不允许访问内网地址 192.168.1.1"],
			["http://[::1]/", "不允许访问内网地址 ::1"],
			["http://[::ffff:127.0.0.1]/", "不允许访问内网地址 ::ffff:7f00:1"],
		];
		for (const [url, message] of rejected) expect(() => checkUrl(url, isBlockedAddress), url).toThrow(message);
		expect(checkUrl("https://example.com/a?b=1#c", isBlockedAddress).href).toBe("https://example.com/a?b=1");
		expect(checkUrl("http://198.18.0.1/", isBlockedAddress).href).toBe("http://198.18.0.1/");
	});
});

describe("web_fetch 的内容处理", () => {
	it("HTML 网页：提取正文转成 Markdown，相对链接补成绝对地址，内嵌图片和脚本去掉；开头写标题和网址", async () => {
		const site = await startFakeSite();
		const { result, text } = await webFetch(site, `${site.base}/article#第二段`);
		expect(text.split("\n").slice(0, 4)).toEqual([
			"标题：一篇测试文章",
			`网址：${site.base}/article`,
			"",
			"## 一篇测试文章",
		]);
		expect(text).toContain(`[相对链接](${site.base}/docs/intro)`);
		expect(text).toContain("[绝对链接](https://example.org/x)");
		expect(text).toContain(`![普通图片](${site.base}/img/a.png)`);
		expect(text).toContain("第三段正文，到这里结束。");
		expect(text).not.toContain("data:image");
		expect(text).not.toContain("脚本");
		expect(text).not.toContain("版权所有");
		expect(result.details).toEqual({
			url: `${site.base}/article`,
			title: "一篇测试文章",
			via: "direct",
			truncated: false,
		});
		// # 后面的部分不发出去；没有改用 Jina。
		expect(site.requests).toEqual(["/article"]);
	});

	it("省略了 <html>、<head>、<body> 的网页也能提取正文和标题", async () => {
		const site = await startFakeSite();
		const { result, text } = await webFetch(site, `${site.base}/no-tags`);
		expect(text).toContain("省略了可选标签的网页正文。");
		expect(result.details).toMatchObject({ title: "省略标签", via: "direct" });
	});

	it("页面自己的 <base> 是相对地址时，先按网址补全，正文里的链接再照它补成绝对地址", async () => {
		const site = await startFakeSite();
		const { text } = await webFetch(site, `${site.base}/relative-base`);
		expect(text).toContain(`[相对于 base 的链接](${site.base}/docs/intro)`);
	});

	it("标题超过 200 个字符时只留前 200 个（按码点算，emoji 不从中间截开），末尾加…，结果开头和 details 里都是；正好 200 个时原样保留", async () => {
		const site = await startFakeSite();
		const { result, text } = await webFetch(site, `${site.base}/long-title`);
		const title = `${"很".repeat(199)}😀…`;
		expect(text.split("\n")[0]).toBe(`标题：${title}`);
		expect(result.details).toMatchObject({ title, via: "direct" });
		// 截断的边界（和 Exa 的说明共用 clip()）：正好 200 个字符时原样保留，多一个才截断。
		expect(clip("字".repeat(200), 200)).toBe("字".repeat(200));
		expect(clip("字".repeat(201), 200)).toBe(`${"字".repeat(200)}…`);
	});

	it("标题里的换行合成一个空格，结果开头和 details 里都是", async () => {
		const site = await startFakeSite();
		const { result, text } = await webFetch(site, `${site.base}/title-newline`);
		expect(text.split("\n")[0]).toBe("标题：这是第一行标题文字 这是第二行标题文字");
		expect(result.details).toMatchObject({ title: "这是第一行标题文字 这是第二行标题文字" });
	});

	it("Markdown、纯文本、JSON、+xml 类型解码后原样返回，换行统一成 \\n；有 BOM 时按 BOM 解码，响应头写了别的字符集也是；gzip 压缩的照常解压", async () => {
		const site = await startFakeSite();
		const markdown = await webFetch(site, `${site.base}/doc.md`);
		expect(markdown.text).toBe(`网址：${site.base}/doc.md\n\n# Markdown 文档\n\n**原样**返回。`);
		expect(markdown.result.details).toEqual({ url: `${site.base}/doc.md`, via: "direct", truncated: false });
		expect((await webFetch(site, `${site.base}/notes.txt`)).text).toBe(
			`网址：${site.base}/notes.txt\n\n纯文本\n第二行`,
		);
		expect((await webFetch(site, `${site.base}/data.json`)).text).toBe(
			`网址：${site.base}/data.json\n\n{"名字":"值"}`,
		);
		expect((await webFetch(site, `${site.base}/feed.atom`)).text).toBe(
			`网址：${site.base}/feed.atom\n\n<feed><title>订阅</title></feed>`,
		);
		expect((await webFetch(site, `${site.base}/utf16.txt`)).text).toBe(
			`网址：${site.base}/utf16.txt\n\nUTF-16 写的文字`,
		);
		expect((await webFetch(site, `${site.base}/bom-latin1`)).text).toBe(
			`网址：${site.base}/bom-latin1\n\n响应头写错了字符集的文字`,
		);
		expect((await webFetch(site, `${site.base}/gzip`)).text).toContain("解压以后的正文。");
	});

	it("GBK 网页：字符集写在响应头里（带不带引号都行）、写在 <meta> 里都能正确解码", async () => {
		const site = await startFakeSite();
		for (const path of ["/gbk-header", "/gbk-quoted", "/gbk-meta"]) {
			const { result, text } = await webFetch(site, `${site.base}${path}`);
			expect(text, path).toContain(GBK_TEXT);
			expect(result.details, path).toMatchObject({ title: "国标网页", via: "direct" });
		}
	});

	it("图片和不支持的类型出错，不改用 Jina", async () => {
		const site = await startFakeSite();
		await expect(webFetch(site, `${site.base}/picture.png`)).rejects.toMatchObject({
			message: "不支持读取图片、音频和视频（image/png）",
		});
		await expect(webFetch(site, `${site.base}/archive.zip`)).rejects.toMatchObject({
			message: "不支持的内容类型（application/zip）",
		});
		expect(jinaRequests(site)).toEqual([]);
	});
});

describe("web_fetch 的网址检查和下载", () => {
	it("被拒绝的网址和地址：出错说明写明原因，被拒绝的地址没有收到请求，也没有发给 Jina", async () => {
		const site = await startFakeSite();
		const rejected: [url: string, message: string][] = [
			["ftp://site.test/", "只允许 http 和 https 网址"],
			[`http://user:pw@site.test:${site.port}/article`, "网址里不能带用户名和密码"],
			["http://localhost:7420/", "不允许访问本机"],
			["http://nas/", "不允许访问内网主机名"],
			// 测试用的地址规则只放行 127.0.0.1。
			[`http://127.0.0.2:${site.port}/article`, "不允许访问内网地址 127.0.0.2"],
			// 连接时检查：evil.test 解析到 10.0.0.1。
			[`http://evil.test:${site.port}/article`, "evil.test 解析到内网地址 10.0.0.1，不允许访问"],
			[`${site.base}/to-blocked`, "重定向到 127.0.0.2：不允许访问内网地址 127.0.0.2"],
		];
		for (const [url, message] of rejected) await expect(webFetch(site, url), url).rejects.toMatchObject({ message });
		// 只有重定向前的那一次请求到了假网站。
		expect(site.requests).toEqual(["/to-blocked"]);
	});

	it("重定向出错的说明不带 Location 的原文：网址无效时不写网址，被拒绝时只写主机名，没有主机名时只写原因", async () => {
		const site = await startFakeSite();
		const rejected: [path: string, message: string][] = [
			["/to-invalid", "重定向的网址无效"],
			["/to-local-long", "重定向到 localhost：不允许访问本机"],
			["/to-file", "重定向被拒绝：只允许 http 和 https 网址"],
		];
		for (const [path, message] of rejected) {
			const failed = await webFetch(site, `${site.base}${path}`).then(
				() => undefined,
				(error: unknown) => error as Error,
			);
			expect(failed?.message, path).toBe(message);
			expect(failed?.message, path).not.toContain(INJECTED);
		}
		expect(jinaRequests(site)).toEqual([]);
	});

	it("重定向：跟随本站的重定向，结果写最终网址；超过 10 次出错，不改用 Jina", async () => {
		const site = await startFakeSite();
		const { result, text } = await webFetch(site, `${site.base}/to-article`);
		expect(text).toContain(`网址：${site.base}/article`);
		expect(result.details).toMatchObject({ url: `${site.base}/article` });
		expect(site.requests).toEqual(["/to-article", "/article"]);

		await expect(webFetch(site, `${site.base}/loop`)).rejects.toMatchObject({ message: "重定向超过 10 次" });
		expect(site.requests.filter((path) => path === "/loop")).toHaveLength(11);
		expect(jinaRequests(site)).toEqual([]);
	});

	it("超过 5 MB 出错：Content-Length 已经超过时不读正文，没写长度时读到 5 MB 就停；不改用 Jina", async () => {
		const site = await startFakeSite();
		for (const path of ["/huge", "/huge-stream"]) {
			await expect(webFetch(site, `${site.base}${path}`), path).rejects.toMatchObject({ message: "网页超过 5 MB" });
		}
		expect(jinaRequests(site)).toEqual([]);
	});

	it("超时：整个下载超过设定的时间就出错，改用 Jina；Jina 也失败时写明两边的原因", async () => {
		const site = await startFakeSite();
		site.jinaStatus = 500;
		const started = Date.now();
		await expect(webFetch(site, `${site.base}/slow`, { web: { timeoutMs: 1_000 } })).rejects.toMatchObject({
			message: "直接读取失败：下载超时（1 秒）；改用 Jina Reader 也失败：HTTP 500",
		});
		expect(Date.now() - started).toBeLessThan(4_000);
		expect(site.requests).toEqual(["/slow", `/jina/${site.base}/slow`]);
	});

	it("主机名对应几个地址、都连不上：出错说明列出每个地址的原因，改用 Jina", async () => {
		const site = await startFakeSite();
		site.jinaStatus = 500;
		// multi.test 对应 127.0.0.2 和 127.0.0.3（这个测试放行它们）；假网站只在 127.0.0.1 上监听，两个都连不上。
		const addresses = ["127.0.0.2", "127.0.0.3"];
		const web: WebFetchOptions = {
			resolve: async (hostname) =>
				hostname === "multi.test" ? addresses.map((address) => ({ address, family: 4 })) : TEST_RESOLVER(hostname),
			isBlocked: (address) => !addresses.includes(address) && TEST_RULE(address),
		};
		const reasons = addresses.map((address) => `connect ECONNREFUSED ${address}:${site.port}`).join("、");
		await expect(webFetch(site, `http://multi.test:${site.port}/article`, { web })).rejects.toMatchObject({
			message: `直接读取失败：连不上：${reasons}；改用 Jina Reader 也失败：HTTP 500`,
		});
		expect(site.requests).toEqual([`/jina/http://multi.test:${site.port}/article`]);
	});

	it("中止：下载随之停止，很快结束，不改用 Jina", async () => {
		const site = await startFakeSite();
		const controller = new AbortController();
		const pending = webFetch(site, `${site.base}/slow`, { signal: controller.signal });
		await vi.waitFor(() => expect(site.requests).toContain("/slow"));
		const started = Date.now();
		controller.abort();
		await expect(pending).rejects.toMatchObject({ message: "已中止" });
		expect(Date.now() - started).toBeLessThan(1_000);
		expect(jinaRequests(site)).toEqual([]);
	});
});

describe("web_fetch 的 Jina 兜底", () => {
	it("只有脚本的页面、403、PDF、不支持的压缩格式改用 Jina：网址写原网址，开头写明经 Jina 读取；404、410 不改用", async () => {
		const site = await startFakeSite();
		for (const path of ["/script-only", "/forbidden", "/paper.pdf", "/zstd"]) {
			const url = `${site.base}${path}`;
			const { result, text } = await webFetch(site, url);
			expect(text.split("\n").slice(0, 5), path).toEqual([
				"标题：Jina 读到的标题",
				`网址：${url}`,
				"经 Jina Reader 读取。",
				"",
				"Title: Jina 读到的标题",
			]);
			expect(text, path).toContain(`经 Jina 读取的正文：${url}`);
			expect(result.details, path).toEqual({ url, title: "Jina 读到的标题", via: "jina", truncated: false });
			expect(site.requests.at(-1), path).toBe(`/jina/${url}`);
		}

		const before = jinaRequests(site).length;
		await expect(webFetch(site, `${site.base}/missing`)).rejects.toMatchObject({ message: "网页不存在（HTTP 404）" });
		await expect(webFetch(site, `${site.base}/gone`)).rejects.toMatchObject({ message: "网页不存在（HTTP 410）" });
		expect(jinaRequests(site)).toHaveLength(before);
	});

	it("解析出来没有根元素的正文（空的、只有注释或 doctype、没有标签的短文字、当成 HTML 的 JSON、没写类型的空正文、204）：改用 Jina", async () => {
		const site = await startFakeSite();
		for (const name of ["empty", "comment", "doctype", "text", "json", "untyped", "no-content"]) {
			const url = `${site.base}/rootless/${name}`;
			const { result } = await webFetch(site, url);
			expect(result.details, name).toEqual({ url, title: "Jina 读到的标题", via: "jina", truncated: false });
			expect(site.requests.at(-1), name).toBe(`/jina/${url}`);
		}
		// 没有标签、但足够长的文字：包上 <body> 以后照常提取，不发给 Jina。
		const url = `${site.base}/rootless/long-text`;
		const { result, text } = await webFetch(site, url);
		expect(result.details).toEqual({ url, via: "direct", truncated: false });
		expect(text).toBe(`网址：${url}\n\n${UNTAGGED_TEXT}`);
		expect(site.requests.at(-1)).toBe("/rootless/long-text");
	});

	it("Jina 也失败时，出错说明写明两边的原因，429 时说明限额；提取到的正文太短时先试 Jina，失败就返回提取到的内容", async () => {
		const site = await startFakeSite();
		site.jinaStatus = 429;
		await expect(webFetch(site, `${site.base}/forbidden`)).rejects.toMatchObject({
			message:
				"直接读取失败：HTTP 403；改用 Jina Reader 也失败：Jina Reader 返回 HTTP 429，可能超过了每分钟 20 次的限额",
		});
		site.jinaStatus = 500;
		await expect(webFetch(site, `${site.base}/script-only`)).rejects.toMatchObject({
			message: "直接读取失败：没有提取到正文；改用 Jina Reader 也失败：HTTP 500",
		});

		const short = await webFetch(site, `${site.base}/short`);
		expect(short.text).toBe(`标题：短页面\n网址：${site.base}/short\n\n只有一句很短的正文。`);
		expect(short.result.details).toMatchObject({ via: "direct" });
		expect(site.requests.at(-1)).toBe(`/jina/${site.base}/short`);
		site.jinaStatus = 200;
		expect((await webFetch(site, `${site.base}/short`)).result.details).toMatchObject({ via: "jina" });
	});

	it("经 Jina 读取时中止：很快结束，出错说明只写已中止；正文太短的页面也不返回提取到的内容", async () => {
		const site = await startFakeSite();
		site.jinaDelayMs = 5_000;
		for (const path of ["/script-only", "/short"]) {
			const controller = new AbortController();
			const pending = webFetch(site, `${site.base}${path}`, { signal: controller.signal });
			await vi.waitFor(() => expect(site.requests.at(-1), path).toBe(`/jina/${site.base}${path}`));
			const started = Date.now();
			controller.abort();
			await expect(pending, path).rejects.toMatchObject({ message: "已中止" });
			expect(Date.now() - started, path).toBeLessThan(1_000);
		}
	});
});

describe("web_fetch 的截断和全文文件", () => {
	it("超过 2000 行：只返回前 2000 行，截断说明写明总行数和接着读的行号；全文存在 web/<任务编号>-<主机名>.md", async () => {
		const site = await startFakeSite();
		const { result, text, cwd } = await webFetch(site, `${site.base}/long`);
		const lines = text.split("\n");
		expect(lines.slice(0, 3)).toEqual([
			`网址：${site.base}/long`,
			"内容较长，下面只有正文的开头（共 2500 行）。全文在工作文件夹的 web/7-site.test.md，用 read 从第 2003 行接着读。",
			"",
		]);
		expect(lines.slice(3)).toEqual(LONG_TEXT.split("\n").slice(0, 2000));
		expect(result.details).toEqual({
			url: `${site.base}/long`,
			via: "direct",
			truncated: true,
			file: "web/7-site.test.md",
		});
		// 文件的第 2003 行正是结果里没有的第 2001 行。
		const file = await readFile(join(cwd, "web", "7-site.test.md"), "utf8");
		expect(file).toBe(`来源：${site.base}/long\n\n${LONG_TEXT}\n`);
		expect(file.split("\n")[2002]).toBe("第 2001 行");
	});

	it("第一行就超过 50 KB 时在这一行里按字符截断；全文写不进去时，截断说明写明原因", async () => {
		const site = await startFakeSite();
		const wide = await webFetch(site, `${site.base}/wide`);
		const [, notice, , body = ""] = wide.text.split("\n");
		expect(notice).toBe(
			"内容较长，下面只有正文的开头（共 1 行）。全文在工作文件夹的 web/7-site.test.md，用 read 从第 3 行接着读。",
		);
		// "字"按 UTF-8 是 3 个字节，50 KB 放得下 17066 个。
		expect(body).toBe(WIDE_TEXT.slice(0, 17_066));

		const unsaved = await webFetch(site, `${site.base}/long`, { withoutEnv: true });
		expect(unsaved.text.split("\n")[1]).toBe(
			"内容较长，下面只有正文的开头（共 2500 行）。全文没能保存：没有执行环境",
		);
		expect(unsaved.result.details).toEqual({ url: `${site.base}/long`, via: "direct", truncated: true });
	});
});

/** 回应成功时的 value；失败时抛出，带上错误码和原因。 */
function okValue<T>(result: Result): T {
	if (!result.ok) throw new Error(`请求失败：${result.error.code} ${result.error.message}`);
	return result.value as T;
}

/** 假模型的一次回答：按给出的顺序调用这些工具。 */
function callTools(...calls: [name: string, args: Parameters<typeof fauxToolCall>[1]][]) {
	return fauxAssistantMessage(
		calls.map(([name, args]) => fauxToolCall(name, args)),
		{ stopReason: "toolUse" },
	);
}

/** 工具结果条目里的消息：工具名、是否出错、内容和 details。 */
type ResultMessage = {
	toolName: string;
	isError: boolean;
	content: { type: string; text?: string }[];
	details?: unknown;
};

/** 结果条目的消息和条目里的诊断。 */
function resultOf(entry: EntryRecord): { message: ResultMessage; diagnostics: unknown[] } {
	const message = entry.model?.[0] as unknown as ResultMessage;
	return { message, diagnostics: (entry.data as { diagnostics?: unknown[] } | undefined)?.diagnostics ?? [] };
}

/** 一条结果消息的全部文字。 */
function allText(message: ResultMessage): string {
	return message.content.map((block) => block.text ?? "").join("\n");
}

/**
 * 启动接着假网站的后端，让假模型依次给出 responses，在新建的 worker 里发一条消息，等到回答 final。返回工具结果条目、数据目录和
 * worker 的编号（#1 是 Router，没有网页工具）。
 */
async function runWithModel(site: FakeSite, responses: ReturnType<typeof fauxAssistantMessage>[], final: string) {
	const { faux, connect, dataDir } = await startTestServer({ web: { fetch: webOptions(site) } });
	faux.setResponses(responses);
	const client = await connect();
	const worker = await createWorker(client);
	okValue(await client.request({ type: "watch", conversationId: worker }));
	okValue(await client.request({ type: "submit", conversationId: worker, requestId: "r-1", text: "读网页" }));
	await client.waitFor(() => {
		const view = client.views.get(worker);
		return isIdle(view) && answers(view).at(-1)?.text === final ? true : undefined;
	});
	return { results: entriesOf(client.views.get(worker), "pi.tool-result").map(resultOf), dataDir, worker };
}

describe("外部内容提示和端到端", () => {
	it("外部内容提示只加在网页工具成功的结果最前面，单独一段；出错的结果和其他工具的结果不变", () => {
		const output = [{ type: "text" as const, text: "网页内容" }];
		expect(markExternal({ name: "web_fetch" }, { output, details: { via: "direct" } })).toEqual({
			output: [{ type: "text", text: EXTERNAL_CONTENT_NOTICE }, ...output],
			details: { via: "direct" },
		});
		expect(markExternal({ name: "web_search" }, { output }).output?.[0]).toEqual({
			type: "text",
			text: EXTERNAL_CONTENT_NOTICE,
		});
		const failed = { output, isError: true };
		expect(markExternal({ name: "web_fetch" }, failed)).toBe(failed);
		const local = { output };
		expect(markExternal({ name: "read" }, local)).toBe(local);
	});

	it("假模型调用 web_fetch：成功的结果以外部内容提示开头，details 符合约定；出错的结果和 bash 的结果不带提示", async () => {
		const site = await startFakeSite();
		const { results } = await runWithModel(
			site,
			[
				callTools(
					["web_fetch", { url: `${site.base}/article` }],
					["web_fetch", { url: "http://localhost:7420/" }],
					["bash", { command: "echo 本地命令" }],
				),
				fauxAssistantMessage("读完了"),
			],
			"读完了",
		);
		const [fetched, rejected, bash] = results.map((result) => result.message);
		expect(fetched).toMatchObject({ toolName: "web_fetch", isError: false });
		expect(fetched?.content[0]).toEqual({ type: "text", text: EXTERNAL_CONTENT_NOTICE });
		expect(fetched?.content[1]?.text).toMatch(/^标题：一篇测试文章\n网址：/);
		expect(fetched?.details).toEqual({
			url: `${site.base}/article`,
			title: "一篇测试文章",
			via: "direct",
			truncated: false,
		});
		expect(rejected).toMatchObject({ toolName: "web_fetch", isError: true });
		expect(allText(rejected!)).toContain("不允许访问本机");
		expect(allText(rejected!)).not.toContain("[外部内容]");
		expect(bash).toMatchObject({ toolName: "bash", isError: false });
		expect(allText(bash!)).toContain("本地命令");
		expect(allText(bash!)).not.toContain("[外部内容]");
	}, 20_000);

	it("长网页经过 Harness：结果里没有 Harness 的截断诊断，全文存在对话工作文件夹的 web/ 里", async () => {
		const site = await startFakeSite();
		const { results, dataDir, worker } = await runWithModel(
			site,
			[callTools(["web_fetch", { url: `${site.base}/long` }]), fauxAssistantMessage("读完了")],
			"读完了",
		);
		const [result] = results;
		expect(result?.diagnostics).toEqual([]);
		const text = allText(result!.message);
		expect(text.startsWith(EXTERNAL_CONTENT_NOTICE)).toBe(true);
		expect(text).toContain("第 2000 行");
		const name = /全文在工作文件夹的 web\/(\d+-site\.test\.md)，用 read 从第 2003 行接着读。/.exec(text)?.[1];
		expect(name).toBeDefined();
		const file = join(dataDir, "workspace", String(worker), "web", name!);
		expect(existsSync(file)).toBe(true);
		expect((await readFile(file, "utf8")).split("\n").slice(2, -1)).toEqual(LONG_TEXT.split("\n"));
	}, 20_000);
});
