// 打开 pi-durable 的 SQLite 存储和 Harness，确保根对话存在（阶段 A-1 文档第 6.2、6.6 节）。
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { type Conversation, createRegistry, Harness, type ModelRef } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

/**
 * 打开数据目录下的 tga.db 和 Harness，然后调用 resume()：上次没做完的工作（比如没答完的回答）从这里接着做。
 * Harness 不装扩展，所以模型没有任何工具。设置全部用 pi-durable 的默认值。
 */
export async function openHarness(dataDir: string, models: Models): Promise<Harness> {
	const storage = await openNodeSqliteStorage(join(dataDir, "tga.db"));
	let harness: Harness;
	try {
		harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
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
