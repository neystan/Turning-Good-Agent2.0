// 打开 pi-durable 的 SQLite 存储和 Harness，确保根对话存在。
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { type Conversation, createRegistry, Harness, type ModelRef, type Report } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { workspaceEnv } from "./execution-env.ts";
import { tgaExtension } from "./extension.ts";
import type { WebFetchOptions } from "./web/web-fetch.ts";

/**
 * 打开数据目录下的 tga.db 和 Harness，然后调用 resume()：上次没做完的工作（比如没答完的回答）从这里接着做。
 * 注册表依次装上 pi 的 CodingTools（读、写、编辑、bash）和 TGA 扩展（系统提示片段、时间标记、改装其中三个工具、
 * 网页工具和外部内容提示）。对话不另外选择扩展，所以所有对话都用这两个，包括装上之前建的。
 * 工具的执行环境由 workspaceEnv() 按对话建。其余设置用 pi-durable 的默认值。
 * models 是函数：Harness 每次用到模型时调用它取当前的 Models，换了模型配置不用重新打开 Harness。
 * onReport 收到 pi-durable 的后台报告：任务出错、存储出错等，这些问题不会出现在任何请求的回应里。
 * web 是只给测试用的网页工具参数，交给 TGA 扩展；tga serve 不传。
 */
export async function openHarness(
	dataDir: string,
	models: () => Models,
	onReport: (report: Report) => void,
	web?: WebFetchOptions,
): Promise<Harness> {
	const registry = createRegistry();
	registry.install(CodingTools);
	registry.install(tgaExtension(dataDir, web));
	const storage = await openNodeSqliteStorage(join(dataDir, "tga.db"));
	let harness: Harness;
	try {
		harness = await Harness.open(
			storage,
			{ models, registry, env: workspaceEnv(dataDir), onReport },
			BACKGROUND_CONTEXT,
		);
	} catch (error) {
		// Harness.open 在有些失败路径上不会关闭存储；存储的 close 可以重复调用，这里总是关一次。
		await storage.close(BACKGROUND_CONTEXT);
		throw error;
	}
	harness.resume();
	return harness;
}

/**
 * 确保根对话存在。根对话已存在时，pi-durable 直接返回它并忽略 agent 参数，
 * 所以默认模型只在第一次创建时用到，之后根对话一直用它创建时的模型。
 */
export function ensureRootConversation(harness: Harness, model: ModelRef): Promise<Conversation> {
	return harness.root(BACKGROUND_CONTEXT, { agent: { model } });
}
