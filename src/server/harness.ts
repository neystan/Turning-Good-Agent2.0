// 打开 pi-durable 的 SQLite 存储和 Harness，确保根对话存在。
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { type Conversation, createRegistry, Harness, type ModelRef, type Report } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import type { Execution } from "./execution-env.ts";
import { tgaExtension, type WebTools } from "./extension.ts";
import type { Memory } from "./memory/memory.ts";

/**
 * 打开数据目录下的 tga.db 和 Harness。不调用 resume()：上次没做完的工作（比如没答完的回答）等调用方开始监听以后
 * 再接着做（startServer()），免得启动失败时已经把模型请求和网页请求重新发出去了。
 * 注册表依次装上 pi 的 CodingTools（读、写、编辑、bash）和 TGA 扩展（系统提示片段、时间标记、改装其中三个工具、
 * 网页工具和外部内容提示、TGA.md 和笔记的工具）。对话不另外选择扩展，所以所有对话都用这两个，包括装上之前建的。
 * 工具的执行环境由 env 按对话建（execution-env.ts 的 Execution.env）。其余设置用 pi-durable 的默认值。
 * models 是函数：Harness 每次用到模型时调用它取当前的 Models，换了模型配置不用重新打开 Harness。
 * onReport 收到 pi-durable 的后台报告：任务出错、存储出错等，这些问题不会出现在任何请求的回应里。
 * web 是网页工具要用的东西（Exa 的连接、测试参数和写日志的函数），memory 是笔记和全文索引，都交给 TGA 扩展。
 */
export async function openHarness(
	dataDir: string,
	models: () => Models,
	onReport: (report: Report) => void,
	web: WebTools,
	env: Execution["env"],
	memory: Memory,
): Promise<Harness> {
	const registry = createRegistry();
	registry.install(CodingTools);
	registry.install(tgaExtension(dataDir, web, memory));
	const storage = await openNodeSqliteStorage(join(dataDir, "tga.db"));
	let harness: Harness;
	try {
		harness = await Harness.open(storage, { models, registry, env, onReport }, BACKGROUND_CONTEXT);
	} catch (error) {
		// Harness.open 在有些失败路径上不会关闭存储；存储的 close 可以重复调用，这里总是关一次。
		await storage.close(BACKGROUND_CONTEXT);
		throw error;
	}
	return harness;
}

/**
 * 确保根对话存在。根对话已存在时，pi-durable 直接返回它并忽略 agent 参数，
 * 所以默认模型只在第一次创建时用到，之后根对话一直用它创建时的模型。
 */
export function ensureRootConversation(harness: Harness, model: ModelRef): Promise<Conversation> {
	return harness.root(BACKGROUND_CONTEXT, { agent: { model } });
}
