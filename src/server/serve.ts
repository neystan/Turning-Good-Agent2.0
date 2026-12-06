// tga serve：解析参数，按顺序启动后端，收到退出信号时关闭（阶段 A-1 文档第 6.1、6.2、6.8 节）。
// 启动和关闭都在 startServer() 里，tga serve 和测试共用。
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { inspect, parseArgs } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, Harness } from "@earendil-works/pi-durable";
import { acquireLock, defaultDataDir, loadOrCreateToken } from "./data-dir.ts";
import { type Gateway, startGateway } from "./gateway.ts";
import { ensureRootConversation, openHarness } from "./harness.ts";
import { loadModels, type ModelSetup } from "./models.ts";
import { StartupError } from "./startup-error.ts";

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
	/** 测试用：直接传入模型（比如假模型），不读 models.json。 */
	models?: ModelSetup;
	/** 写后端日志（连接建立和断开、错误）；不传就不写。 */
	log?: (line: string) => void;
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
	/** 按阶段文档第 6.8 节关闭后端，并释放单实例锁。可以重复调用。 */
	close(): Promise<void>;
};

/**
 * 按顺序启动后端：建数据目录、加单实例锁、准备令牌、读取 models.json、打开 Harness 并接着做上次没做完的工作、
 * 确保根对话存在、开始监听。任何一步失败，都先释放已经拿到的 Harness 和锁，再把错误抛给调用方。
 * 预料之中的失败是 StartupError。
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
		const gateway = await startGateway({ harness, token, port: options.port, log: options.log ?? (() => {}) });
		return { port: gateway.port, harness, root, token, close: closer(harness, gateway, releaseLock) };
	} catch (error) {
		// 要报告的是启动失败的原因；关闭 Harness 时再出的错不再抛出，免得盖住它。
		await harness?.close(BACKGROUND_CONTEXT).catch(() => {});
		releaseLock();
		throw error;
	}
}

/**
 * 生成后端的关闭函数，重复调用时返回同一个结果。顺序：停止接受新连接；关闭 Harness（所有 watch 以 ended 结束，
 * 正在进行的模型请求被停下，下次启动时重新发送）；等 watch.end 推送完，用 1001 关闭所有连接（最多等 5 秒，
 * 到时强行断开剩下的连接）；释放锁。
 */
function closer(harness: Harness, gateway: Gateway, releaseLock: () => void): () => Promise<void> {
	let closing: Promise<void> | undefined;
	const close = async () => {
		gateway.stopAccepting();
		try {
			await harness.close(BACKGROUND_CONTEXT);
		} finally {
			await gateway.closeConnections();
			releaseLock();
		}
	};
	return () => {
		closing ??= close();
		return closing;
	};
}

/** tga serve 命令：解析参数，启动后端，打印启动信息，收到 Ctrl+C 或 SIGTERM 时关闭。返回进程的退出码。 */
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
	await waitForSignal();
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
