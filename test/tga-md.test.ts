import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, type Message } from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished } from "vitest";
import type { Result } from "../src/protocol/messages.ts";
import { readTgaMd, tgaMdPath, tgaMdSection } from "../src/server/tga-md.ts";
import type { TestClient } from "./fixtures/test-client.ts";
import { startTestServer } from "./fixtures/test-server.ts";
import { answers, entriesOf, isIdle } from "./fixtures/view.ts";

/** 回应成功时的 value；失败时抛出，带上错误码和原因。 */
function okValue<T>(result: Result): T {
	if (!result.ok) throw new Error(`请求失败：${result.error.code} ${result.error.message}`);
	return result.value as T;
}

/** 新建一个临时数据目录，测试结束时删掉。 */
async function tempDataDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "tga-md-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
	return dir;
}

/** 新建一个对话，返回它的编号。 */
async function create(client: TestClient): Promise<number> {
	return okValue<{ conversationId: number }>(await client.request({ type: "create", modelFrom: 1 })).conversationId;
}

/** 开始看一个对话。 */
async function watch(client: TestClient, conversationId: number): Promise<void> {
	okValue(await client.request({ type: "watch", conversationId }));
}

let nextRequest = 0;

/** 在一个已经在看的对话里发一条消息，等到对话空闲、一共有 count 条回答。 */
async function ask(client: TestClient, conversationId: number, text: string, count: number): Promise<void> {
	nextRequest++;
	okValue(await client.request({ type: "submit", conversationId, requestId: `r-${nextRequest}`, text }));
	await client.waitFor(() => {
		const view = client.views.get(conversationId);
		return answers(view).length === count && isIdle(view) ? true : undefined;
	});
}

/** 假模型依次回答 count 次（"第 N 条回答"），每次都先把这次请求的消息记进 requests。 */
function recordAll(requests: (readonly Message[])[], count: number) {
	return Array.from({ length: count }, (_, index) => (context: { messages: readonly Message[] }) => {
		requests.push(context.messages);
		return fauxAssistantMessage(`第 ${index + 1} 条回答`);
	});
}

/**
 * 一次请求里实际生效的系统提示片段：按顺序重放各条系统消息，同名的原地替换，null 撤掉，撤掉以后再加的排到最后，
 * 和 pi-durable 重放的做法一样。
 */
function sectionsOf(messages: readonly Message[]): Map<string, string> {
	const shown = new Map<string, string>();
	for (const message of messages) {
		if (message.role !== "system") continue;
		for (const [key, value] of Object.entries(message.sections ?? {})) {
			if (value === null) shown.delete(key);
			else shown.set(key, value);
		}
	}
	return shown;
}

/** 一次请求里实际生效的片段名，按顺序。 */
function sectionKeys(messages: readonly Message[]): string[] {
	return [...sectionsOf(messages).keys()];
}

/** 一次请求里最后一条系统消息带的片段名。 */
function lastSystemKeys(messages: readonly Message[]): string[] {
	const last = messages.findLast((message) => message.role === "system");
	return last?.role === "system" ? Object.keys(last.sections ?? {}) : [];
}

/** TGA.md 的内容是 text 时，请求里片段 tga_md 的样子。 */
function tagged(text: string): string {
	return `<tga_md>\n${tgaMdSection(text)}\n</tga_md>`;
}

/** 对话里 pi.system 条目的条数。 */
function systemCount(client: TestClient, conversationId: number): number {
	return entriesOf(client.views.get(conversationId), "pi.system").length;
}

describe("读 TGA.md", () => {
	it("在数据目录里；去掉开头的 BOM，换行统一成 \\n；文件不存在时是空的", async () => {
		const dataDir = await tempDataDir();
		expect(tgaMdPath(dataDir)).toBe(join(dataDir, "TGA.md"));
		expect(await readTgaMd(dataDir)).toBe("");
		await writeFile(join(dataDir, "TGA.md"), "﻿## 用户\r\n称呼：小林\r单独的回车也算换行\n");
		expect(await readTgaMd(dataDir)).toBe("## 用户\n称呼：小林\n单独的回车也算换行\n");
	});

	it("其他错误照常抛出，比如 TGA.md 被换成了文件夹", async () => {
		const dataDir = await tempDataDir();
		await mkdir(join(dataDir, "TGA.md"));
		await expect(readTgaMd(dataDir)).rejects.toMatchObject({ code: "EISDIR" });
	});
});

describe("片段 tga_md 的内容", () => {
	it("一行说明、空一行，再接全文，末尾的空白去掉", () => {
		expect(tgaMdSection("## 用户\n称呼：小林\n\n \n")).toBe(
			"下面是 TGA.md 的全文。它是所有对话共用的一份 Markdown 文件，写着用户是谁、你是谁和做事的规矩；要修改，用 edit_tga_md 工具。\n\n## 用户\n称呼：小林",
		);
	});

	it("只有空白时不放这个片段", () => {
		expect(tgaMdSection("")).toBeUndefined();
		expect(tgaMdSection(" \n\t\n")).toBeUndefined();
	});
});

describe("注入", () => {
	it("每个对话的请求里都有片段 tga_md，排在运行环境前面；手工改了以后，各对话的下一次请求就是新内容，只多一条 pi.system", async () => {
		const { faux, connect, dataDir } = await startTestServer();
		const path = join(dataDir, "TGA.md");
		// 手工写的文件：带 BOM，Windows 的换行。
		await writeFile(path, "﻿## 用户\r\n称呼：小林\r\n");
		const requests: (readonly Message[])[] = [];
		faux.setResponses(recordAll(requests, 4));
		const client = await connect();
		const other = await create(client);
		await watch(client, 1);
		await watch(client, other);

		await ask(client, 1, "你好", 1);
		await ask(client, other, "你好", 1);
		for (const request of requests) {
			expect(sectionKeys(request)).toEqual(["tga_md", "environment"]);
			expect(sectionsOf(request).get("tga_md")).toBe(tagged("## 用户\n称呼：小林\n"));
		}
		expect(systemCount(client, 1)).toBe(1);
		expect(systemCount(client, other)).toBe(1);

		// 不重启后端，直接改文件。
		await writeFile(path, "﻿## 用户\r\n称呼：小林\r\n喜欢简短的回答\r\n");
		await ask(client, 1, "再问一个", 2);
		await ask(client, other, "再问一个", 2);
		for (const request of requests.slice(2)) {
			expect(sectionKeys(request)).toEqual(["tga_md", "environment"]);
			expect(sectionsOf(request).get("tga_md")).toBe(tagged("## 用户\n称呼：小林\n喜欢简短的回答\n"));
			expect(lastSystemKeys(request)).toEqual(["tga_md"]);
		}
		expect(systemCount(client, 1)).toBe(2);
		expect(systemCount(client, other)).toBe(2);
	});

	it("不存在或只有空白时没有这个片段；第一次出现多两条 pi.system，没改不多，删掉多一条并撤掉片段", async () => {
		const { faux, connect, dataDir } = await startTestServer();
		const path = join(dataDir, "TGA.md");
		const requests: (readonly Message[])[] = [];
		faux.setResponses(recordAll(requests, 5));
		const client = await connect();
		await watch(client, 1);

		await ask(client, 1, "第 1 个问题", 1);
		expect(sectionKeys(requests[0]!)).toEqual(["environment"]);
		expect(systemCount(client, 1)).toBe(1);

		await writeFile(path, " \n\n");
		await ask(client, 1, "第 2 个问题", 2);
		expect(sectionKeys(requests[1]!)).toEqual(["environment"]);
		expect(systemCount(client, 1)).toBe(1);

		// 第一次出现：要排在已经显示的 environment 前面，pi-durable 先撤掉已显示的片段，再按顺序全部重加。
		await writeFile(path, "## 做事规范\n先说结论。\n");
		await ask(client, 1, "第 3 个问题", 3);
		expect(sectionKeys(requests[2]!)).toEqual(["tga_md", "environment"]);
		expect(sectionsOf(requests[2]!).get("tga_md")).toBe(tagged("## 做事规范\n先说结论。\n"));
		expect(systemCount(client, 1)).toBe(3);

		await ask(client, 1, "第 4 个问题", 4);
		expect(sectionsOf(requests[3]!)).toEqual(sectionsOf(requests[2]!));
		expect(systemCount(client, 1)).toBe(3);

		await rm(path);
		await ask(client, 1, "第 5 个问题", 5);
		expect(sectionKeys(requests[4]!)).toEqual(["environment"]);
		expect(lastSystemKeys(requests[4]!)).toEqual(["tga_md"]);
		expect(systemCount(client, 1)).toBe(4);
	});

	it("读不了时沿用这个对话已经显示的内容（还没显示过就不放），后端日志记一行，回答照常进行", async () => {
		const { faux, connect, dataDir, logs } = await startTestServer();
		const path = join(dataDir, "TGA.md");
		const requests: (readonly Message[])[] = [];
		faux.setResponses(recordAll(requests, 3));
		const client = await connect();
		await watch(client, 1);
		const reports = () => logs.filter((line) => line.startsWith("后台报告 extension_error"));

		// 被换成了文件夹，这个对话还没显示过 TGA.md：不放这个片段。
		await mkdir(path);
		await ask(client, 1, "第 1 个问题", 1);
		expect(sectionKeys(requests[0]!)).toEqual(["environment"]);
		expect(reports()).toHaveLength(1);

		await rm(path, { recursive: true });
		await writeFile(path, "## 用户\n称呼：小林\n");
		await ask(client, 1, "第 2 个问题", 2);
		const shown = tagged("## 用户\n称呼：小林\n");
		expect(sectionsOf(requests[1]!).get("tga_md")).toBe(shown);
		const count = systemCount(client, 1);

		// 显示过以后又读不了：沿用显示过的内容，不写 pi.system。
		await rm(path);
		await mkdir(path);
		await ask(client, 1, "第 3 个问题", 3);
		expect(sectionKeys(requests[2]!)).toEqual(["tga_md", "environment"]);
		expect(sectionsOf(requests[2]!).get("tga_md")).toBe(shown);
		expect(systemCount(client, 1)).toBe(count);
		expect(reports()).toHaveLength(2);
		for (const line of reports()) {
			expect(line).toContain("对话 1）");
			expect(line).toContain("EISDIR");
		}
		expect(answers(client.views.get(1)).map((answer) => answer.text)).toEqual([
			"第 1 条回答",
			"第 2 条回答",
			"第 3 条回答",
		]);
	});
});
