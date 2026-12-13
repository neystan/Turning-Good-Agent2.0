// tga serve 命令：先解析参数，参数没问题时才加载后端（serve.ts 和它依赖的 pi-durable、linkedom 等）。
// 所以 tga serve --help 和参数出错时马上就有输出，不用先等后端的模块加载完。
import { parseArgs } from "node:util";

const DEFAULT_PORT = 7420;

const SERVE_HELP = `用法：tga serve [选项]

选项：
  --data <目录>       数据目录，默认 ~/.tgagent/server
  --port <端口>       监听的端口，默认 ${DEFAULT_PORT}（只监听 127.0.0.1）
  --sandbox <容器名>  读、写、编辑、bash 和 stdio MCP 服务在这个 Podman 容器里执行（只支持 Linux）
                      不带时在本机执行，不隔离
  -h, --help          显示这段帮助
`;

/** 容器名：字母、数字、下划线、点和减号，开头是字母或数字。它会成为 podman 的一个参数，不能以减号开头。 */
const CONTAINER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/**
 * tga serve 命令：解析参数，参数没问题时再加载后端、交给 serve.ts 的 runServer() 运行，返回进程的退出码。
 * --help 打印用法，退出码 0；参数不对时打印原因和用法，退出码 1。这两种情况都不加载后端的模块。
 * 不检查 --sandbox 说的容器在不在、能不能用：容器不可用时后端也要能启动。
 */
export async function serveCommand(args: readonly string[]): Promise<number> {
	let values: { data?: string; port?: string; sandbox?: string; help?: boolean };
	try {
		({ values } = parseArgs({
			args: [...args],
			options: {
				data: { type: "string" },
				port: { type: "string" },
				sandbox: { type: "string" },
				help: { type: "boolean", short: "h" },
			},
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
	const { sandbox } = values;
	if (sandbox !== undefined) {
		const problem = sandboxProblem(sandbox, process.platform);
		if (problem !== undefined) {
			process.stderr.write(`${problem}\n\n${SERVE_HELP}`);
			return 1;
		}
	}
	const { runServer } = await import("./serve.ts");
	return runServer(values.data, port, sandbox);
}

/** 解析端口参数：0 到 65535 的整数，否则返回 undefined。 */
function parsePort(text: string): number | undefined {
	if (!/^\d+$/.test(text)) return undefined;
	const port = Number(text);
	return port <= 65535 ? port : undefined;
}

/** --sandbox 用不了的原因：不是 Linux，或者容器名不合规；没有问题时返回 undefined。导出给测试用。 */
export function sandboxProblem(name: string, platform: NodeJS.Platform): string | undefined {
	if (platform !== "linux") return "--sandbox 只支持 Linux";
	if (!CONTAINER_NAME.test(name)) return "容器名只能由字母、数字、下划线、点和减号组成，开头是字母或数字";
	return undefined;
}
