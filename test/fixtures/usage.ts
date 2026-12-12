// 测试用：用量账本（pi.usage）里的一项，就是 pi-ai 的 Usage。
import type { UsageState } from "@earendil-works/pi-durable";

/** 一项用量：输入、输出、缓存读、缓存写的 token 数和费用的合计；token 总数是四项之和，分项的费用都填 0。 */
export function usage(
	input: number,
	output: number,
	cacheRead: number,
	cacheWrite: number,
	cost: number,
): UsageState["models"][string] {
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}
