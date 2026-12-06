// 测试用：在子进程里用假模型启动后端，数据目录由第一个参数给出。用于需要"强行结束进程"的测试。
// 启动成功后打印 ready 并一直运行，等测试把进程强行结束；启动失败时把错误说明打印到 stderr，退出码 1。
import { setTimeout as sleep } from "node:timers/promises";
import { startServer } from "../../src/server/serve.ts";
import { fauxModels } from "./faux-models.ts";

const dataDir = process.argv[2];
if (dataDir === undefined) throw new Error("用法：start-server.ts <数据目录>");

try {
	// 故意不保留返回值。测试用 --expose-gc 启动时，先做两轮垃圾回收再报告就绪：
	// 单实例锁不能依赖调用方是否还引用着 startServer 的返回值。
	await startServer({ dataDir, models: fauxModels() });
	if (globalThis.gc) {
		globalThis.gc();
		await sleep(50);
		globalThis.gc();
	}
	process.stdout.write("ready\n");
	// 后端还没有监听（A-1 第 4 步才加），进程里没有让它保持运行的东西，这里用一个定时器代替。
	setInterval(() => {}, 60_000);
} catch (error) {
	process.stderr.write(`${(error as Error).message}\n`);
	process.exitCode = 1;
}
