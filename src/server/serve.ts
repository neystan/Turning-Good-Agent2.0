// 后端：按顺序启动，收到退出信号或存储出错时关闭。
// 启动和关闭都在 startServer() 里，tga serve 和测试共用；tga serve 的参数在 serve-command.ts 里解析，之后才加载这个模块。
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { inspect } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, Harness, Report } from "@earendil-works/pi-durable";
import { removeLeftoverTemps } from "../shared/atomic-write.ts";
import { acquireLock, defaultDataDir, loadOrCreateToken } from "./data-dir.ts";
import { type DreamingTask, dreamingTask } from "./dreaming/task.ts";
import { type Execution, openExecution } from "./execution-env.ts";
import { tgaExtension } from "./extension.ts";
import { type Gateway, startGateway } from "./gateway.ts";
import { type Clock, ensureRootConversation, openHarness } from "./harness.ts";
import { McpServices } from "./mcp/services.ts";
import { prepareEmbedder } from "./memory/embedder.ts";
import { Memory, type VectorizerLoader } from "./memory/memory.ts";
import { fileModelConfig, fixedModelConfig } from "./model-config.ts";
import { loadModels, type ModelSetup } from "./models.ts";
import { routerExtension } from "./router/extension.ts";
import { reportExtension } from "./router/report.ts";
import { ensureDaily, shownTitle } from "./router/worker.ts";
import { writeBuiltinSkills } from "./skills/builtin.ts";
import { Skills } from "./skills/catalog.ts";
import { StartupError } from "./startup-error.ts";
import { tgaMdPath } from "./tga-md.ts";
import type { WebFetchOptions } from "./web/web-fetch.ts";
import { ExaConnection, type ExaOptions } from "./web/web-search.ts";

export type ServerOptions = {
	/** 数据目录，不存在就创建。 */
	dataDir: string;
	/** 监听的端口；传 0 时由系统分配。 */
	port: number;
	/**
	 * 容器模式：读、写、编辑、bash 和 stdio MCP 服务在这个名字的 Podman 容器里执行（tga serve --sandbox）。
	 * 不传就是本机模式：在本机、以运行后端的账户执行，不隔离。
	 */
	sandbox?: string;
	/** 测试用：直接传入模型（比如假模型），不读也不写 models.json；照样能列出模型、换模型。 */
	models?: ModelSetup;
	/** 写后端日志（连接建立和断开、错误、pi-durable 的后台报告）；不传就不写。 */
	log?: (line: string) => void;
	/**
	 * 测试用：让网页工具连本机的假服务。fetch 是 web_fetch 的地址规则、DNS 解析、Jina 的地址和超时，
	 * exa 是 Exa 的地址和请求超时。tga serve 不传。
	 */
	web?: { readonly fetch?: WebFetchOptions; readonly exa?: ExaOptions };
	/**
	 * 笔记的向量器（B-5b）：开始监听以后在后台调用，好了以后三处改用打分。tga serve 传 prepareEmbedder（第一次启动时
	 * 下载模型文件）；测试传假的，或者不传：不传就不用向量，三处照 B-5 的关键词，也不下载。
	 */
	embedder?: VectorizerLoader;
	/** 测试用：Harness 的时钟（假时钟，拨钟就能让定时任务到点）。tga serve 不传，用 pi-durable 的默认值。 */
	clock?: Clock;
};

/** 一个已经启动的后端。 */
export type Server = {
	/** 实际监听的端口。 */
	port: number;
	harness: Harness;
	/** 记忆：笔记、全文索引和笔记的向量。测试用它等后台的向量工作做完（vectorsIdle()）。 */
	memory: Memory;
	/** 根对话（编号 1），就是 Router。 */
	root: Conversation;
	/** 《日常》：后端启动时确保存在的 worker（阶段文档 C-1 的 6.1）。测试在它里面和 TGA 对话。 */
	daily: Conversation;
	/** 后端装上的整理任务的定义（dreaming/task.ts 的 dreamingTask()）。测试用它启用记忆整理（setDreamModel()）。 */
	dreaming: DreamingTask;
	/** 访问令牌，握手时检查。 */
	token: string;
	/** 容器模式下的容器名，就是启动时收到的 sandbox；本机模式下没有。启动信息按它写，不按命令行参数写。 */
	sandbox?: string;
	/**
	 * 存储出错时完成，值是出错的原因。这时 pi-durable 已经自己关闭，后端不能再处理任何请求，应当关闭后退出；
	 * 重新启动会从已提交的状态恢复。正常运行时一直不完成。
	 */
	failed: Promise<unknown>;
	/** 关闭后端（顺序见 closer()），并释放单实例锁。可以重复调用。 */
	close(): Promise<void>;
};

/**
 * 按顺序启动后端：建数据目录（只有自己能进，0700）、加单实例锁、清理上次没写完的临时文件、准备令牌、读取 models.json、
 * 建 Exa 的连接（不联网）和工具的执行环境（不启动守护进程）、打开笔记和全文索引、写进内置的 skill、打开 Harness、
 * 确保根对话（Router）存在并只选用 Router 的扩展、确保《日常》存在、开始监听，最后才接着做上次没做完的工作，
 * 并在后台发现 MCP 工具、补对话的索引、准备笔记的向量器（给了 embedder 时）。任何一步失败，
 * 都先释放已经拿到的网关、Harness、Exa 和 MCP 服务的连接、执行环境、全文索引和锁，再把错误抛给调用方。预料之中的失败是 StartupError。
 */
export async function startServer(options: ServerOptions): Promise<Server> {
	const { dataDir } = options;
	const log = options.log ?? (() => {});
	// 数据目录里有所有对话和密钥：新建时只让自己进（上层目录也是新建的话同样）。已有的目录不改，Windows 上不起作用。
	await mkdir(dataDir, { recursive: true, mode: 0o700 });
	const releaseLock = acquireLock(dataDir);
	const failed = Promise.withResolvers<unknown>();
	const exa = new ExaConnection(options.web?.exa);
	let mcp: McpServices | undefined;
	const execution = openExecution({ dataDir, sandbox: options.sandbox, log });
	let memory: Memory | undefined;
	let harness: Harness | undefined;
	let gateway: Gateway | undefined;
	try {
		const modelsPath = join(dataDir, "models.json");
		// 拿到锁以后才清理：这时没有别的后端在写这些文件。
		await removeLeftoverTemps(modelsPath, log);
		await removeLeftoverTemps(tgaMdPath(dataDir), log);
		const token = await loadOrCreateToken(dataDir);
		const { models, defaultModel } = options.models ?? (await loadModels(modelsPath));
		const modelConfig =
			options.models === undefined ? fileModelConfig(modelsPath, models, log) : fixedModelConfig(models);
		memory = await Memory.open(dataDir, log);
		// 内置的 skill 在打开 Harness 之前写好，第一次请求就有；这时执行环境还没用过，容器里没有 TGA 起的命令在用它们。
		await writeBuiltinSkills(dataDir, log);
		// skill 的目录：这时不读文件夹，每次准备请求时才看一遍（规格 3.18）。
		const skills = new Skills(dataDir, log);
		const notes = memory;
		// 处理函数和 Router 的卡片用的时钟和 Harness 的一样：测试传了假时钟时用它，tga serve 用 pi-durable 的默认值 Date.now。
		const now = options.clock?.now ?? Date.now;
		// 整理任务的定义：装进 TGA 扩展，也交给网关建任务用。它要的后端服务等打开数据库以后、任务醒来时才取。
		const dreaming = dreamingTask(() => ({
			harness: backend.harness,
			scan: backend.scanSubmissions,
			memory: notes,
			dataDir,
		}));
		// 扩展先注册，等打开数据库并启动调度后才会用到 Harness 和存储：整理任务醒来、拼 Router 的卡片、写回报。
		const backend = await openHarness(
			dataDir,
			() => modelConfig.current(),
			(report) => {
				log(reportLine(report));
				if (report.kind === "storage_failed") failed.resolve(report.error);
			},
			(abortTask) => [
				tgaExtension(
					dataDir,
					{ exa, fetch: options.web?.fetch, log },
					notes,
					skills,
					abortTask,
					dreaming,
					shownTitle,
				),
				reportExtension(() => backend.scanSubmissions),
				routerExtension({ dataDir, log, now, harness: () => backend.harness }),
			],
			execution.env,
			options.clock,
		);
		harness = backend.harness;
		const root = await ensureRootConversation(harness, backend.registry, defaultModel);
		const daily = await harness.conversation(await ensureDaily(harness, defaultModel), BACKGROUND_CONTEXT);
		if (daily === undefined) throw new Error("《日常》建好以后找不到");
		mcp = new McpServices(dataDir, backend.registry, log, { sandbox: options.sandbox });
		gateway = await startGateway({
			harness,
			models: modelConfig,
			mcp,
			memory,
			dreaming,
			token,
			port: options.port,
			log,
			now,
		});
		// 在监听成功后才联系外部服务。配置、网络异常不影响普通对话，也不记录可能带密钥的异常原文。
		void mcp.reload().catch(() => log("加载 MCP 服务失败"));
		// 开始监听以后才接着做上次没做完的工作：端口被占用等启动失败时，上次的模型请求、网页请求不会先重新发出去。
		// 监听之后、这里之前收到的请求照常处理：只读的请求不启动 pi-durable 的调度，submit、abort 会顺带启动它（规范 2.2）。
		harness.resume();
		const opened = harness;
		memory.startBackfill((read) => opened.commit(read, BACKGROUND_CONTEXT));
		if (options.embedder !== undefined) memory.startVectors(options.embedder);
		const close = closer(harness, exa, mcp, execution, memory, gateway, releaseLock);
		return {
			port: gateway.port,
			harness,
			memory,
			root,
			daily,
			dreaming,
			token,
			sandbox: options.sandbox,
			failed: failed.promise,
			close,
		};
	} catch (error) {
		// 要报告的是启动失败的原因；关闭时再出的错不再抛出，免得盖住它。顺序和 closer() 一样。
		gateway?.stopAccepting();
		await memory?.stopBackground();
		await harness?.close(BACKGROUND_CONTEXT).catch(() => {});
		await Promise.all([exa.close(), mcp?.close()]);
		execution.close();
		memory?.close();
		await gateway?.closeConnections();
		releaseLock();
		throw error;
	}
}

/**
 * 生成后端的关闭函数，重复调用时返回同一个结果。顺序：停止接受新连接；停下后台补对话的索引（补完正在补的那一批）
 * 和笔记的向量（中止模型文件的下载，补算完正在算的那一条），释放向量模型；
 * 关闭 Harness（所有 watch 以 ended 结束，正在进行的模型请求被停下，下次启动时重新发送；正在执行的工具被中止）；
 * 断开 Exa 和配置的 MCP 服务的连接；
 * 断开执行环境的连接（守护进程结束它起的所有命令再退出，这时已经没有工具调用在用它）；关掉全文索引；
 * 等 watch.end 推送完，用 1001 关闭所有连接（最多等 5 秒，到时强行断开剩下的连接）；释放锁。
 */
function closer(
	harness: Harness,
	exa: ExaConnection,
	mcp: McpServices,
	execution: Execution,
	memory: Memory,
	gateway: Gateway,
	releaseLock: () => void,
): () => Promise<void> {
	let closing: Promise<void> | undefined;
	const close = async () => {
		gateway.stopAccepting();
		await memory.stopBackground();
		try {
			await harness.close(BACKGROUND_CONTEXT);
		} finally {
			await Promise.all([exa.close(), mcp.close()]);
			execution.close();
			memory.close();
			await gateway.closeConnections();
			releaseLock();
		}
	};
	return () => {
		closing ??= close();
		return closing;
	};
}

/**
 * 把 pi-durable 的一条后台报告写成一行日志：种类；报告里有的任务（编号、种类、所在的对话），没有任务时的对话编号，
 * 扩展名、原因、重启次数、出错的宿主回调；最后是错误。不写对话内容。导出给测试用。
 * 例：后台报告 task_interrupted（任务 52：generation，对话 41；原因 restart_limit，重启 5 次）：……
 */
export function reportLine(report: Report): string {
	const parts: string[] = [];
	const task = "task" in report ? report.task : undefined;
	if (task !== undefined) parts.push(`任务 ${task.id}：${task.kind}，对话 ${task.conversationId}`);
	else if ("conversationId" in report && report.conversationId !== undefined)
		parts.push(`对话 ${report.conversationId}`);
	const details: string[] = [];
	if ("extension" in report && report.extension !== undefined) details.push(`扩展 ${report.extension}`);
	if ("reason" in report) details.push(`原因 ${report.reason}`);
	if ("restarts" in report) details.push(`重启 ${report.restarts} 次`);
	if ("callback" in report) details.push(`回调 ${report.callback}`);
	if (details.length > 0) parts.push(details.join("，"));
	const about = parts.length === 0 ? "" : `（${parts.join("；")}）`;
	return `后台报告 ${report.kind}${about}：${inspect(report.error)}`;
}

/**
 * tga serve 解析完参数以后做的事：启动后端，打印启动信息，收到 Ctrl+C 或 SIGTERM 时关闭；存储出错时也关闭，退出码 1。
 * data 是 --data 给的目录，没给时用默认的数据目录，相对路径按当前目录转成绝对路径。sandbox 是 --sandbox 给的容器名。
 * 启动信息里写明工具在哪里执行：服务器上的服务文件漏了 --sandbox 时，从这一行看得出来。返回进程的退出码。
 */
export async function runServer(data: string | undefined, port: number, sandbox?: string): Promise<number> {
	const dataDir = resolve(data ?? defaultDataDir());

	let server: Server;
	try {
		server = await startServer({
			dataDir,
			port,
			sandbox,
			log: printLog,
			embedder: (signal) => prepareEmbedder(dataDir, printLog, signal),
		});
	} catch (error) {
		// 预料之中的失败只打印说明；其他异常是程序错误，打印调用栈。
		process.stderr.write(`${error instanceof StartupError ? error.message : inspect(error)}\n`);
		return 1;
	}
	const { model } = await server.root.agent(BACKGROUND_CONTEXT);
	process.stdout.write(
		[
			"已启动",
			`  数据目录：${dataDir}`,
			`  地址：ws://127.0.0.1:${server.port}`,
			`  根对话的模型：${model === undefined ? "未设置" : `${model.provider}/${model.modelId}`}`,
			`  执行环境：${server.sandbox === undefined ? "本机，不隔离" : `容器 ${server.sandbox}`}`,
			"",
		].join("\n"),
	);
	const failure = await Promise.race([
		waitForSignal().then(() => undefined),
		server.failed.then((error) => ({ error })),
	]);
	if (failure !== undefined) {
		// 出错的原因已经随后台报告写进日志。Harness 已经自己关闭，再关一次可能报错；这里只要断开连接、释放锁。
		printLog("存储出错，后端无法继续运行，正在退出；重新启动 tga serve 会从已提交的状态恢复");
		await server.close().catch(() => {});
		return 1;
	}
	printLog("正在关闭（再按一次 Ctrl+C 立即退出）");
	await server.close();
	printLog("已关闭");
	return 0;
}

/** 打印一行后端日志，前面加上本地时间。 */
function printLog(line: string): void {
	const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
	process.stdout.write(`[${time}] ${line}\n`);
}

/** 等到第一次 Ctrl+C（SIGINT）或 SIGTERM。之后再收到时立即退出，不等关闭完成。 */
function waitForSignal(): Promise<void> {
	return new Promise((resolve) => {
		let received = false;
		const onSignal = () => {
			if (received) process.exit(1);
			received = true;
			resolve();
		};
		process.on("SIGINT", onSignal);
		process.on("SIGTERM", onSignal);
	});
}
