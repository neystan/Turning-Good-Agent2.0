// 打开 pi-durable 的 SQLite 存储和 Harness，确保根对话存在。
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
	type Conversation,
	createRegistry,
	type Extension,
	Harness,
	type HarnessSettings,
	type ModelRef,
	type Registry,
	type RegistryReader,
	type Report,
	type SetTimer,
	type Storage,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { DREAMING_EXTENSION } from "./dreaming/task.ts";
import type { Execution } from "./execution-env.ts";
import { ROUTER_EXTENSION } from "./router/extension.ts";
import type { AbortTask } from "./schedule/tool.ts";
import { subagentEnv } from "./subagent/child.ts";

/**
 * 测试用的时钟（阶段文档 B-6 的 6.8）：交给 Harness 的 now 和 setTimer（HarnessOptions），测试拨钟就能让定时任务到点。
 * tga serve 不传，用 pi-durable 的默认值（Date.now、setTimeout）。
 */
export type Clock = { readonly now: () => number; readonly setTimer: SetTimer };

/**
 * 只给 Router（#1）选用的扩展（阶段文档 C-1 的 6.1）：Router 的扩展，和记忆整理的扩展（整理任务建在 #1 上，
 * 要在 #1 选用的扩展里找到它的钩子）。它们不在默认选用里，worker 和子对话都没有。
 */
export const ROUTER_SELECTION: readonly string[] = [ROUTER_EXTENSION, DREAMING_EXTENSION];

/**
 * 默认选用的扩展：注册表里装了的，去掉只给 Router 的，按安装的先后。Harness 每次用到设置时都调它，所以启动后才装的
 * MCP 扩展一装上，worker 下一次请求就有它的工具（第 1 步核实）。其余设置用 pi-durable 的默认值。
 */
export function defaultSettings(registry: RegistryReader<ToolRegistration>): HarnessSettings {
	return {
		extensions: registry
			.snapshot()
			.installed()
			.filter((extension) => !ROUTER_SELECTION.includes(extension.name)),
	};
}

/**
 * 打开数据目录下的 tga.db 和 Harness。不调用 resume()：上次没做完的工作（比如没答完的回答）等调用方开始监听以后
 * 再接着做（startServer()），免得启动失败时已经把模型请求和网页请求重新发出去了。
 * 注册表先装上 pi 的 CodingTools（读、写、编辑、bash），再按顺序装上 extensions 给的应用扩展（TGA 扩展、记忆整理、Router）。
 * worker 和子对话用默认选用的扩展（defaultSettings()），Router 只选它自己的（ensureRootConversation()）。
 * 启动方在服务就绪时经同一注册表装入获准的 MCP 工具。
 * 工具的执行环境由 env 按对话建（execution-env.ts 的 Execution.env），经 subagentEnv() 交给 Harness：子对话的工作文件夹
 * 在主对话的文件夹里。clock 只给测试用。
 * models 是函数：Harness 每次用到模型时调用它取当前的 Models，换了模型配置不用重新打开 Harness。
 * onReport 收到 pi-durable 的后台报告：任务出错、存储出错等，这些问题不会出现在任何请求的回应里。
 * 由启动方组装应用扩展。这里只提供需要已打开 Harness 的任务取消能力。
 */
export async function openHarness(
	dataDir: string,
	models: () => Models,
	onReport: (report: Report) => void,
	extensions: (abortTask: AbortTask) => readonly Extension<ToolRegistration>[],
	env: Execution["env"],
	clock?: Clock,
): Promise<{ harness: Harness; registry: Registry; scanSubmissions: Storage["scanSubmissions"] }> {
	const registry = createRegistry();
	registry.install(CodingTools);
	// 取消定时任务要用 Harness.abortTask()，工具接口里没有。扩展要在 Harness 打开之前装好，所以先给它这个函数，打开以后才接上。
	let opened: Harness | undefined;
	const abortTask: AbortTask = async (id, context) => {
		if (opened === undefined) throw new Error("后端还没打开，取消不了定时任务");
		return opened.abortTask(id, context);
	};
	for (const extension of extensions(abortTask)) registry.install(extension);
	const storage = await openNodeSqliteStorage(join(dataDir, "tga.db"));
	let harness: Harness;
	try {
		harness = await Harness.open(
			storage,
			{ models, registry, env: subagentEnv(env), onReport, settings: () => defaultSettings(registry), ...clock },
			BACKGROUND_CONTEXT,
		);
	} catch (error) {
		// Harness.open 在有些失败路径上不会关闭存储；存储的 close 可以重复调用，这里总是关一次。
		await storage.close(BACKGROUND_CONTEXT);
		throw error;
	}
	opened = harness;
	// Harness 不能分页查历史提交，只交出查询函数，存储仍由 Harness 管理。
	return { harness, registry, scanSubmissions: storage.scanSubmissions.bind(storage) };
}

/**
 * 确保根对话（Router，#1）存在，并让它只选用 ROUTER_SELECTION 里的扩展（阶段文档 C-1 的 6.1）。根对话已存在时，
 * pi-durable 直接返回它并忽略 agent 参数，所以默认模型只在第一次创建时用到，之后根对话一直用它创建时的模型；
 * 扩展每次启动都再配置一遍，已经是这样时不写任何东西（第 1 步核实）。
 */
export async function ensureRootConversation(
	harness: Harness,
	registry: RegistryReader<ToolRegistration>,
	model: ModelRef,
): Promise<Conversation> {
	const snapshot = registry.snapshot();
	const extensions = ROUTER_SELECTION.flatMap((name) => snapshot.extension(name) ?? []);
	const root = await harness.root(BACKGROUND_CONTEXT, { agent: { model, extensions } });
	await root.configure({ extensions }, BACKGROUND_CONTEXT);
	return root;
}
