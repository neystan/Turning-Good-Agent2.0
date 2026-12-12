// 打开 pi-durable 的 SQLite 存储和 Harness，确保根对话存在。
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
	type Conversation,
	createRegistry,
	Harness,
	type ModelRef,
	type Report,
	type SetTimer,
	type Storage,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import type { Execution } from "./execution-env.ts";
import { tgaExtension, type WebTools } from "./extension.ts";
import type { Memory } from "./memory/memory.ts";
import type { AbortTask } from "./schedule/tool.ts";
import type { Skills } from "./skills/catalog.ts";
import { subagentEnv } from "./subagent/child.ts";

/**
 * 测试用的时钟（阶段文档 B-6 的 6.8）：交给 Harness 的 now 和 setTimer（HarnessOptions），测试拨钟就能让定时任务到点。
 * tga serve 不传，用 pi-durable 的默认值（Date.now、setTimeout）。
 */
export type Clock = { readonly now: () => number; readonly setTimer: SetTimer };

/**
 * 打开数据目录下的 tga.db 和 Harness。不调用 resume()：上次没做完的工作（比如没答完的回答）等调用方开始监听以后
 * 再接着做（startServer()），免得启动失败时已经把模型请求和网页请求重新发出去了。
 * 注册表依次装上 pi 的 CodingTools（读、写、编辑、bash）和 TGA 扩展（系统提示片段（包括 skill 的目录）、时间标记、
 * 改装其中三个工具、网页工具和外部内容提示、TGA.md 和笔记的工具、定时任务和它的工具、后台命令、子 agent）。对话不另外选择扩展，
 * 所以所有对话都用这两个，包括装上之前建的。
 * 工具的执行环境由 env 按对话建（execution-env.ts 的 Execution.env），经 subagentEnv() 交给 Harness：子对话的工作文件夹
 * 在主对话的文件夹里。clock 只给测试用；其余设置用 pi-durable 的默认值。
 * models 是函数：Harness 每次用到模型时调用它取当前的 Models，换了模型配置不用重新打开 Harness。
 * onReport 收到 pi-durable 的后台报告：任务出错、存储出错等，这些问题不会出现在任何请求的回应里。
 * web 是网页工具要用的东西（Exa 的连接、测试参数和写日志的函数），memory 是笔记和全文索引，skills 是 skill 的目录，
 * 都交给 TGA 扩展。
 */
export async function openHarness(
	dataDir: string,
	models: () => Models,
	onReport: (report: Report) => void,
	web: WebTools,
	env: Execution["env"],
	memory: Memory,
	skills: Skills,
	clock?: Clock,
): Promise<{ harness: Harness; scanSubmissions: Storage["scanSubmissions"] }> {
	const registry = createRegistry();
	registry.install(CodingTools);
	// 取消定时任务要用 Harness.abortTask()，工具接口里没有。扩展要在 Harness 打开之前装好，所以先给它这个函数，打开以后才接上。
	let opened: Harness | undefined;
	const abortTask: AbortTask = async (id, context) => {
		if (opened === undefined) throw new Error("后端还没打开，取消不了定时任务");
		return opened.abortTask(id, context);
	};
	registry.install(tgaExtension(dataDir, web, memory, skills, abortTask));
	const storage = await openNodeSqliteStorage(join(dataDir, "tga.db"));
	let harness: Harness;
	try {
		harness = await Harness.open(
			storage,
			{ models, registry, env: subagentEnv(env), onReport, ...clock },
			BACKGROUND_CONTEXT,
		);
	} catch (error) {
		// Harness.open 在有些失败路径上不会关闭存储；存储的 close 可以重复调用，这里总是关一次。
		await storage.close(BACKGROUND_CONTEXT);
		throw error;
	}
	opened = harness;
	// Harness 不能分页查历史提交，只交出查询函数，存储仍由 Harness 管理。
	return { harness, scanSubmissions: storage.scanSubmissions.bind(storage) };
}

/**
 * 确保根对话存在。根对话已存在时，pi-durable 直接返回它并忽略 agent 参数，
 * 所以默认模型只在第一次创建时用到，之后根对话一直用它创建时的模型。
 */
export function ensureRootConversation(harness: Harness, model: ModelRef): Promise<Conversation> {
	return harness.root(BACKGROUND_CONTEXT, { agent: { model } });
}
