import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

// 只跑 test/ 下的测试：根目录下本地克隆的 pi/（没有提交进仓库）也有测试文件，不能扫进来。
export default defineConfig({
	test: {
		include: ["test/**/*.test.ts"],
		// 测试进程会加载 node:sqlite，关掉它的实验性警告。
		execArgv: ["--disable-warning=ExperimentalWarning"],
		// 每条测试最多 20 秒（默认 5 秒）：很多用例要起后端、等模型回答，里面自己的等待就写着 10 到 20 秒，
		// 全量并行跑、机器忙时 5 秒不够，会被误判成失败。
		testTimeout: 20_000,
		// 最多 8 个进程同时跑：每个测试文件都要起后端和线程，16 核全开时总用时不变、互相抢得更厉害（2026-12-16 各试两轮）。
		maxWorkers: Math.min(8, availableParallelism()),
	},
});
