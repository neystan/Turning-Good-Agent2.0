import { defineConfig } from "vitest/config";

// 只跑 test/ 下的测试：根目录下本地克隆的 pi/（没有提交进仓库）也有测试文件，不能扫进来。
export default defineConfig({
	test: {
		include: ["test/**/*.test.ts"],
		// 测试进程会加载 node:sqlite，关掉它的实验性警告（阶段 A-1 文档第 6.3 节）。
		execArgv: ["--disable-warning=ExperimentalWarning"],
	},
});
