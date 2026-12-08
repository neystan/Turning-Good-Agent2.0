// tga serve 命令：先解析参数，参数没问题时才加载后端（serve.ts 和它依赖的 pi-durable、linkedom 等）。
// 所以 tga serve --help 和参数出错时马上就有输出，不用先等后端的模块加载完。
import { parseArgs } from "node:util";

const DEFAULT_PORT = 7420;

const SERVE_HELP = `用法：tga serve [选项]

选项：
  --data <目录>   数据目录，默认 ~/.tgagent/server
  --port <端口>   监听的端口，默认 ${DEFAULT_PORT}（只监听 127.0.0.1）
  -h, --help      显示这段帮助
`;

/**
 * tga serve 命令：解析参数，参数没问题时再加载后端、交给 serve.ts 的 runServer() 运行，返回进程的退出码。
 * --help 打印用法，退出码 0；参数不对时打印原因和用法，退出码 1。这两种情况都不加载后端的模块。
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
	const { runServer } = await import("./serve.ts");
	return runServer(values.data, port);
}

/** 解析端口参数：0 到 65535 的整数，否则返回 undefined。 */
function parsePort(text: string): number | undefined {
	if (!/^\d+$/.test(text)) return undefined;
	const port = Number(text);
	return port <= 65535 ? port : undefined;
}
