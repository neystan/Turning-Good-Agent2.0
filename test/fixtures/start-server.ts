// 测试用：在子进程里用假模型启动后端，由 child-server.ts 启动和结束。
// 参数：数据目录，以及 JSON 写的选项（见 ChildServerOptions）。
// 启动成功后打印"ready <端口>"，之后靠监听保持运行，等测试把进程强行结束；启动失败时把错误说明打印到 stderr，退出码 1。
import { setTimeout as sleep } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { startServer } from "../../src/server/serve.ts";
import type { ChildServerOptions } from "./child-server.ts";
import { fauxModels } from "./faux-models.ts";

const [dataDir, json = "{}"] = process.argv.slice(2);
if (dataDir === undefined) throw new Error("用法：start-server.ts <数据目录> [选项 JSON]");
const options = JSON.parse(json) as ChildServerOptions;

try {
	const setup = fauxModels({ tokensPerSecond: options.tokensPerSecond });
	const toolCall =
		options.bash === undefined
			? []
			: [
					fauxAssistantMessage(
						[
							fauxToolCall("bash", {
								command: options.bash,
								...(options.bashBackground ? { run_in_background: true } : {}),
							}),
						],
						{ stopReason: "toolUse" },
					),
				];
	if (options.mcpTool) {
		toolCall.push(fauxAssistantMessage([fauxToolCall(options.mcpTool, {})], { stopReason: "toolUse" }));
	}
	setup.faux.setResponses([...toolCall, ...(options.answers ?? []).map((text) => fauxAssistantMessage(text))]);
	// 只取端口，故意不保留返回的对象。测试用 --expose-gc 启动时，先做两轮垃圾回收再报告就绪：
	// 单实例锁不能依赖调用方是否还引用着 startServer 的返回值。
	const { port } = await startServer({ dataDir, port: options.port ?? 0, models: setup });
	if (globalThis.gc) {
		globalThis.gc();
		await sleep(50);
		globalThis.gc();
	}
	process.stdout.write(`ready ${port}\n`);
} catch (error) {
	process.stderr.write(`${(error as Error).message}\n`);
	process.exitCode = 1;
}
