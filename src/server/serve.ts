// 后端的启动和关闭（阶段 A-1 文档第 6.1、6.2 节）。tga serve 和测试都用 startServer()。
// 目前做到启动顺序的第 6 步（根对话），监听和 tga serve 命令在 A-1 第 4 步加上。
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, Harness } from "@earendil-works/pi-durable";
import { acquireLock, loadOrCreateToken } from "./data-dir.ts";
import { ensureRootConversation, openHarness } from "./harness.ts";
import { loadModels, type ModelSetup } from "./models.ts";

export type ServerOptions = {
	/** 数据目录，不存在就创建。 */
	dataDir: string;
	/** 测试用：直接传入模型（比如假模型），不读 models.json。 */
	models?: ModelSetup;
};

/** 一个已经启动的后端。 */
export type Server = {
	harness: Harness;
	/** 根对话（编号 1）。 */
	root: Conversation;
	/** 访问令牌，握手时检查。 */
	token: string;
	/** 关闭 Harness，再释放单实例锁。可以重复调用。 */
	close(): Promise<void>;
};

/**
 * 按顺序启动后端：建数据目录、加单实例锁、准备令牌、读取 models.json、打开 Harness 并接着做上次没做完的工作、确保根对话存在。
 * 任何一步失败，都先释放已经拿到的 Harness 和锁，再把错误抛给调用方。预料之中的失败是 StartupError。
 */
export async function startServer(options: ServerOptions): Promise<Server> {
	const { dataDir } = options;
	await mkdir(dataDir, { recursive: true });
	const releaseLock = acquireLock(dataDir);
	let harness: Harness | undefined;
	try {
		const token = await loadOrCreateToken(dataDir);
		const { models, defaultModel } = options.models ?? (await loadModels(join(dataDir, "models.json")));
		harness = await openHarness(dataDir, models);
		const root = await ensureRootConversation(harness, defaultModel);
		return { harness, root, token, close: closer(harness, releaseLock) };
	} catch (error) {
		// 要报告的是启动失败的原因；关闭 Harness 时再出的错不再抛出，免得盖住它。
		await harness?.close(BACKGROUND_CONTEXT).catch(() => {});
		releaseLock();
		throw error;
	}
}

/** 生成后端的关闭函数：先关 Harness，再释放锁；重复调用时返回同一个结果。 */
function closer(harness: Harness, releaseLock: () => void): () => Promise<void> {
	let closing: Promise<void> | undefined;
	return () => {
		closing ??= harness.close(BACKGROUND_CONTEXT).finally(releaseLock);
		return closing;
	};
}
