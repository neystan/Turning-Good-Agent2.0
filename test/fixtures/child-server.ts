// 测试用：在子进程里启动后端（脚本是 start-server.ts），以及强行结束它。用于需要"强行结束进程"的测试。
import { type ChildProcess, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./start-server.ts", import.meta.url));

/** 子进程后端的选项，写成 JSON 作为 start-server.ts 的第二个参数。 */
export type ChildServerOptions = {
	/** 监听的端口，默认 0（由系统分配）。 */
	port?: number;
	/** 假模型的第一条回答改成用 bash 执行这条命令，之后才是 answers。 */
	bash?: string;
	/** bash 那一次设 run_in_background（后台命令，只在 Linux 上有，规格 3.16）。 */
	bashBackground?: boolean;
	/** 在测试进程被强行结束之前，让假模型调用一次指定的 MCP 工具。 */
	mcpTool?: string;
	/** 依次预设给假模型的回答。 */
	answers?: string[];
	/** 假模型的吐字速度（每秒多少 token）；不设时一次吐完。 */
	tokensPerSecond?: number;
};

export type ChildServer = {
	readonly child: ChildProcess;
	/** 启动成功时为监听的端口；启动失败时为 undefined。 */
	readonly port: number | undefined;
	/** 启动失败时的退出码。 */
	readonly exitCode: number | null;
	readonly stderr: string;
};

/**
 * 在子进程里启动后端，等到它报告就绪，或者退出。
 * 子进程带 --expose-gc 启动，脚本在报告就绪前做垃圾回收，顺带确认单实例锁不会因为没人引用而丢失。
 */
export function spawnServer(dataDir: string, options: ChildServerOptions = {}): Promise<ChildServer> {
	const child = spawn(process.execPath, [
		"--disable-warning=ExperimentalWarning",
		"--expose-gc",
		SCRIPT,
		dataDir,
		JSON.stringify(options),
	]);
	let stdout = "";
	let stderr = "";
	return new Promise((resolve, reject) => {
		child.on("error", reject);
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			stdout += chunk;
			const ready = /^ready (\d+)$/m.exec(stdout);
			if (ready !== null) resolve({ child, port: Number(ready[1]), exitCode: null, stderr });
		});
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.on("close", (exitCode) => resolve({ child, port: undefined, exitCode, stderr }));
	});
}

/** 强行结束子进程（Windows 上是 TerminateProcess），等它真正退出。 */
export function killChild(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
	return new Promise((resolve) => {
		child.once("exit", () => resolve());
		child.kill("SIGKILL");
	});
}
