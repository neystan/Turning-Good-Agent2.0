// 本机用 pi-mcp 直接起服务。容器模式下同一条标准输入先交给容器内的启动程序，然后只传 MCP 消息。
import { readFile } from "node:fs/promises";
import { StdioTransport } from "@earendil-works/pi-mcp";
import { sandboxExec } from "../execution-env.ts";
import type { StdioConfig } from "./config.ts";

/** 只继承查找程序、用户目录、临时目录和语言所需的变量。Windows 的环境变量名不分大小写。 */
function baseEnv(): Record<string, string> {
	const names =
		process.platform === "win32"
			? [
					"PATH",
					"PATHEXT",
					"SYSTEMROOT",
					"COMSPEC",
					"TEMP",
					"TMP",
					"USERPROFILE",
					"APPDATA",
					"LOCALAPPDATA",
					"PROGRAMFILES",
				]
			: ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TMPDIR"];
	const env: Record<string, string> = Object.create(null);
	for (const name of names) {
		const value = process.env[name];
		if (value !== undefined) env[name] = value;
	}
	return env;
}

/** 仅在容器内解开启动参数。宿主机上的 podman 不使用服务的 PATH 等环境变量，命令行也不带密钥。 */
class SandboxTransport extends StdioTransport {
	readonly #config: StdioConfig;

	/** 宿主机只执行固定的 podman 命令。无特权 Podman 需要自己的运行目录。 */
	constructor(sandbox: string, script: string, config: StdioConfig) {
		const [command, ...args] = sandboxExec(sandbox, "/usr/bin/node", "--input-type=module", "-e", script);
		const env = baseEnv();
		if (process.env.XDG_RUNTIME_DIR) env.XDG_RUNTIME_DIR = process.env.XDG_RUNTIME_DIR;
		super({ command, args, env, inheritEnv: false });
		this.#config = config;
	}

	/** 第一行仅供容器内的启动程序读取。pi-mcp 等 start 返回以后才发送 initialize。 */
	override async start(): Promise<void> {
		await super.start();
		const { command, args, env } = this.#config;
		await super.send({ jsonrpc: "2.0", method: "tga/start", params: { command, args, env } });
	}
}

/** 为一个服务建独立连接。两种模式都不继承后端的全部环境，不把子进程的标准错误转发到日志。 */
export async function stdioTransport(config: StdioConfig, sandbox: string | undefined): Promise<StdioTransport> {
	if (sandbox !== undefined) {
		const script = await readFile(new URL("./sandbox-stdio.mjs", import.meta.url), "utf8");
		return new SandboxTransport(sandbox, script, config);
	}
	const env = baseEnv();
	for (const [key, value] of Object.entries(config.env ?? {})) {
		env[process.platform === "win32" ? key.toUpperCase() : key] = value;
	}
	return new StdioTransport({ command: config.command, args: config.args, env, inheritEnv: false });
}
