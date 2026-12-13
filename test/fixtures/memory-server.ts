// 测试用：记忆（B-5）和定时任务（B-6）的测试共用的后端和读取函数：在临时数据目录上用假模型启动后端，发消息，
// 读条目、工具结果和笔记文件。
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type FauxProviderHandle, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { Conversation, EntryRecord } from "@earendil-works/pi-durable";
import { expect, onTestFinished } from "vitest";
import type { Clock } from "../../src/server/harness.ts";
import type { VectorizerLoader } from "../../src/server/memory/memory.ts";
import { type Server, startServer } from "../../src/server/serve.ts";
import { type FauxOptions, fauxModels } from "./faux-models.ts";

const ctx = BACKGROUND_CONTEXT;

/** 新建一个临时数据目录，测试结束时删掉。 */
export async function tempDataDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "tga-memory-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
	return dir;
}

export type Started = {
	readonly server: Server;
	readonly models: ReturnType<typeof fauxModels>["models"];
	readonly faux: FauxProviderHandle;
	readonly logs: string[];
};

/**
 * 在 dataDir 上用假模型启动后端，测试结束时关掉（已经关过的不再关）。options 是假模型的设置（比如上下文窗口）；
 * embedder 是笔记的向量器（B-5b，测试里给假的），不给就不用向量；clock 是 Harness 的假时钟（B-6），不给就用真的时钟。
 */
export async function start(
	dataDir: string,
	options: FauxOptions = {},
	embedder?: VectorizerLoader,
	clock?: Clock,
): Promise<Started> {
	const setup = fauxModels(options);
	const logs: string[] = [];
	const server = await startServer({
		dataDir,
		port: 0,
		models: setup,
		log: (line) => logs.push(line),
		...(embedder === undefined ? {} : { embedder }),
		...(clock === undefined ? {} : { clock }),
	});
	onTestFinished(() => server.close());
	return { server, models: setup.models, faux: setup.faux, logs };
}

/** 新建一个对话（假模型 faux-1）。 */
export function newConversation(server: Server): Promise<Conversation> {
	return server.harness.createConversation(
		{ ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-1" } } },
		ctx,
	);
}

/** 发一条消息，等它被回答、对话空闲。 */
export async function ask(conversation: Conversation, text: string): Promise<void> {
	const submission = await conversation.submit({ type: "input", content: text }, ctx);
	expect((await submission.wait(ctx)).status).toBe("done");
	await conversation.waitForIdle(ctx);
}

/** 对话的全部条目，按顺序。 */
export async function entries(conversation: Conversation): Promise<EntryRecord[]> {
	const page = await conversation.entries({ order: "ascending" }, 1000, undefined, ctx);
	return [...page.items];
}

/** 用户消息的条目编号，按顺序。 */
export async function userEntryIds(conversation: Conversation): Promise<number[]> {
	return (await entries(conversation)).filter((entry) => entry.kind === "pi.user").map((entry) => entry.id);
}

export type ToolResult = { toolName: string; isError: boolean; text: string; details?: Record<string, unknown> };

/**
 * 工具结果，按模型调用的顺序（同时执行的一轮，结果条目按完成的先后写进对话）：工具名、是否出错、
 * 文字（出错时包括诊断）和 details。
 */
export async function results(conversation: Conversation): Promise<ToolResult[]> {
	const all = await entries(conversation);
	const callIds = all.flatMap((entry) => {
		const message = entry.model?.[0];
		if (entry.kind !== "pi.assistant" || message?.role !== "assistant") return [];
		return message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : []));
	});
	const byCall = new Map<string, ToolResult>();
	for (const entry of all) {
		if (entry.kind !== "pi.tool-result") continue;
		const message = entry.model?.[0] as unknown as {
			toolCallId: string;
			toolName: string;
			isError: boolean;
			content: { type: string; text?: string }[];
			details?: Record<string, unknown>;
		};
		byCall.set(message.toolCallId, {
			toolName: message.toolName,
			isError: message.isError,
			text: message.content.map((item) => item.text ?? "").join(""),
			details: message.details,
		});
	}
	return callIds.flatMap((id) => byCall.get(id) ?? []);
}

/** 假模型的一次回答：按顺序调用这些工具。 */
export function calls(...list: [string, Parameters<typeof fauxToolCall>[1]][]) {
	return fauxAssistantMessage(
		list.map(([name, args]) => fauxToolCall(name, args)),
		{ stopReason: "toolUse" },
	);
}

/** 笔记文件的内容；不存在时为 undefined。 */
export async function noteFile(dataDir: string, name: string): Promise<string | undefined> {
	return readFile(join(dataDir, "memory", name), "utf8").catch(() => undefined);
}
