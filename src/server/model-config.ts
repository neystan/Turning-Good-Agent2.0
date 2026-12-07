// 运行中的模型配置：持有当前的 Models，按需重新读取 models.json；读到写错的文件时，继续用上次读成功的那份。
import type { Models } from "@earendil-works/pi-ai";
import { readModels } from "./models.ts";

/** 重新读取的结果：成功时没有 problems；失败时是问题列表，这时用的仍是上次读成功的配置。 */
export type ReloadResult = { readonly problems?: readonly string[] };

export type ModelConfig = {
	/** 当前的 Models。Harness 每次用到模型时都调用它，所以重新读取后马上生效；正在进行的请求不受影响。 */
	current(): Models;
	/** 重新读取 models.json：成功时整份换上新的；失败时保留原来的，返回问题列表。 */
	reload(): Promise<ReloadResult>;
};

/**
 * 来自 models.json 的模型配置。initial 是启动时读成功的那份。
 * 重新读取失败时写一行日志，附上问题列表；问题只说位置和原因，不带字段的值，所以不会把密钥写进日志。
 */
export function fileModelConfig(path: string, initial: Models, log: (line: string) => void): ModelConfig {
	let current = initial;
	return {
		current: () => current,
		async reload() {
			const read = await readModels(path);
			if (read.ok) {
				current = read.models;
				return {};
			}
			const lines = read.problems.map((problem) => `  ${problem}`).join("\n");
			log(`重新读取 models.json 失败，仍在用上次读成功的配置：\n${lines}`);
			return { problems: read.problems };
		},
	};
}

/** 固定的模型配置：不读也不写 models.json，重新读取什么都不做。测试时直接传入假模型用。 */
export function fixedModelConfig(models: Models): ModelConfig {
	return {
		current: () => models,
		reload: async () => ({}),
	};
}
