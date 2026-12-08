// tga serve：解析参数，按顺序启动后端，收到退出信号或存储出错时关闭。
// 启动和关闭都在 startServer() 里，tga serve 和测试共用。
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { inspect, parseArgs } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, Harness, Report } from "@earendil-works/pi-durable";
import { acquireLock, defaultDataDir, loadOrCreateToken } from "./data-dir.ts";
import { type Gateway, startGateway } from "./gateway.ts";
import { ensureRootConversation, openHarness } from "./harness.ts";
import { fileModelConfig, fixedModelConfig } from "./model-config.ts";
import { loadModels, type ModelSetup } from "./models.ts";
import { StartupError } from "./startup-error.ts";
import type { WebFetchOptions } from "./web/web-fetch.ts";
import { ExaConnection, type ExaOptions } from "./web/web-search.ts";

const DEFAULT_PORT = 7420;

const SERVE_HELP = `用法：tga serve [选项]

选项：
  --data <目录>   数据目录，默认 ~/.tgagent/server
  --port <端口>   监听的端口，默认 ${DEFAULT_PORT}（只监听 127.0.0.1）
  -h, --help      显示这段帮助
`;

export type ServerOptions = {
	/** 数据目录，不存在就创建。 */
	dataDir: string;
	/** 监听的端口；传 0 时由系统分配。 */
	port: number;
	/** 测试用：直接传入模型（比如假模型），不读也不写 models.json；照样能列出模型、换模型。 */
	models?: ModelSetup;
	/** 写后端日志（连接建立和断开、错误、pi-durable 的后台报告）；不传就不写。 */
	log?: (line: string) => void;
	/**
	 * 测试用：让网页工具连本机的假服务。fetch 是 web_fetch 的地址规则、DNS 解析、Jina 的地址和超时，
	 * exa 是 Exa 的地址和请求超时。tga serve 不传。
	 */
	web?: { readonly fetch?: WebFetchOptions; readonly exa?: ExaOptions };
};

/** 一个已经启动的后端。 */
export type Server = {
	/** 实际监听的端口。 */
	port: number;
	harness: Harness;
	/** 根对话（编号 1）。 */
	root: Conversation;
	/** 访问令牌，握手时检查。 */
	token: string;
	/**
	 * 存储出错时完成，值是出错的原因。这时 pi-durable 已经自己关闭，后端不能再处理任何请求，应当关闭后退出；
	 * 重新启动会从已提交的状态恢复。正常运行时一直不完成。
	 */
	failed: Promise<unknown>;
	/** 关闭后端（顺序见 closer()），并释放单实例锁。可以重复调用。 */
	close(): Promise<void>;
};

/**
 * 按顺序启动后端：建数据目录、加单实例锁、准备令牌、读取 models.json、建 Exa 的连接（不联网）、
 * 打开 Harness 并接着做上次没做完的工作、确保根对话存在、开始监听。任何一步失败，都先释放已经拿到的 Harness、
 * Exa 的连接和锁，再把错误抛给调用方。预料之中的失败是 StartupError。
 */
export async function startServer(options: ServerOptions): Promise<Server> {
	const { dataDir } = options;
	const log = options.log ?? (() => {});
	await mkdir(dataDir, { recursive: true });
	const releaseLock = acquireLock(dataDir);
	const failed = Promise.withResolvers<unknown>();
	const exa = new ExaConnection(options.web?.exa);
	let harness: Harness | undefined;
	try {
		const token = await loadOrCreateToken(dataDir);
		const modelsPath = join(dataDir, "models.json");
		const { models, defaultModel } = options.models ?? (await loadModels(modelsPath));
		const modelConfig =
			options.models === undefined ? fileModelConfig(modelsPath, models, log) : fixedModelConfig(models);
		harness = await openHarness(
			dataDir,
			() => modelConfig.current(),
			(report) => {
				log(reportLine(report));
				if (report.kind === "storage_failed") failed.resolve(report.error);
			},
			{ exa, fetch: options.web?.fetch },
		);
		const root = await ensureRootConversation(harness, defaultModel);
		const gateway = await startGateway({ harness, models: modelConfig, token, port: options.port, log });
		const close = closer(harness, exa, gateway, releaseLock);
		return { port: gateway.port, harness, root, token, failed: failed.promise, close };
	} catch (error) {
		// 要报告的是启动失败的原因；关闭 Harness 时再出的错不再抛出，免得盖住它。
		await harness?.close(BACKGROUND_CONTEXT).catch(() => {});
		await exa.close();
		releaseLock();
		throw error;
	}
}

/**
 * 生成后端的关闭函数，重复调用时返回同一个结果。顺序：停止接受新连接；关闭 Harness（所有 watch 以 ended 结束，
 * 正在进行的模型请求被停下，下次启动时重新发送）；断开 Exa 的连接（没连过时什么都不做）；等 watch.end 推送完，
 * 用 1001 关闭所有连接（最多等 5 秒，到时强行断开剩下的连接）；释放锁。
 */
function closer(harness: Harness, exa: ExaConnection, gateway: Gateway, releaseLock: () => void): () => Promise<void> {
	let closing: Promise<void> | undefined;
	const close = async () => {
		gateway.stopAccepting();
		try {
			await harness.close(BACKGROUND_CONTEXT);
		} finally {
			await exa.close();
			await gateway.closeConnections();
			releaseLock();
		}
	};
	return () => {
		closing ??= close();
		return closing;
	};
}

/** 把 pi-durable 的一条后台报告写成一行日志：种类、相关的任务和对话、错误。不写对话内容。 */
function reportLine(report: Report): string {
	const task =
		"task" in report && report.task !== undefined
			? `（任务 ${report.task.id}：${report.task.kind}，对话 ${report.task.conversationId}）`
			: "";
	return `后台报告 ${report.kind}${task}：${inspect(report.error)}`;
}

/**
 * tga serve 命令：解析参数，启动后端，打印启动信息，收到 Ctrl+C 或 SIGTERM 时关闭。
 * 存储出错时也关闭，退出码 1。返回进程的退出码。
 */
export async function serveCommand(args: readonly string[]): Promise<number> {
	let values: { data?: string; port?: string; help?: boolean };
	try {
		({ values } = parseArgs({
			args: [...args],
			options: { data: { type: "string" }, port: { type: "string" }, help: { type: "boolean", short: "h" } },
		}));
	} catch (error) {
		process.stderr.write(`参数有误：${(error as Error).message}\n\n${SERVE_HELP}`);
		return 1;
	}
	if (values.help) {
		process.stdout.write(SERVE_HELP);
		return 0;
	}
	const port = values.port === undefined ? DEFAULT_PORT : parsePort(values.port);
	if (port === undefined) {
		process.stderr.write(`端口必须是 0 到 65535 之间的整数\n\n${SERVE_HELP}`);
		return 1;
	}
	const dataDir = resolve(values.data ?? defaultDataDir());

	let server: Server;
	try {
		server = await startServer({ dataDir, port, log: printLog });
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

/** 解析端口参数：0 到 65535 的整数，否则返回 undefined。 */
function parsePort(text: string): number | undefined {
	if (!/^\d+$/.test(text)) return undefined;
	const port = Number(text);
	return port <= 65535 ? port : undefined;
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
