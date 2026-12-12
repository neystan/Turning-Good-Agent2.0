// /usage 面板里的文字（阶段文档 B-8 的 6.2）：本对话按模型分开的输入（缓存命中率）、输出和估算的费用，以及所有对话的合计。
// 本对话的账本是 CLI 订阅对话时收到的 pi.usage，所有对话的合计是后端的 Harness.usage()。只把数据变成文字，不碰终端。
import type { UsageState } from "@earendil-works/pi-durable";
import { visibleWidth } from "@earendil-works/pi-tui";
import { costText, safeText, tokensOf, tokenText, type UsageCounts } from "./render.ts";

/** 面板最后一行灰色说明的前半句：费用是按价格表估算的。 */
export const USAGE_NOTE = "费用按 pi-ai 内置的价格表估算，和厂商的账单可能对不上。";

/** 面板里的一行：名字和三段写好的文字，以及排序用的费用和 token 数。 */
type Row = {
	readonly name: string;
	readonly input: string;
	readonly output: string;
	readonly cost: string;
	readonly sortCost: number;
	readonly sortTokens: number;
};

/** 输入：输入、缓存读、缓存写之和；有缓存读写时括号里写缓存命中率（缓存读 ÷ 输入，取整数百分比），和 pi 的 /session 一样。 */
function inputText(usage: UsageCounts): string {
	const input = usage.input + usage.cacheRead + usage.cacheWrite;
	const text = `输入 ${tokenText(input)}`;
	if (usage.cacheRead + usage.cacheWrite === 0) return text;
	return `${text}（缓存命中 ${Math.round((usage.cacheRead / input) * 100)}%）`;
}

/** 账本里的一项写成一行：费用为 0 时写"价格未知"（自定义厂商的模型费用记为 0）。名字来自后端，先去掉控制序列。 */
function rowOf(name: string, usage: UsageCounts): Row {
	const cost = usage.cost.total;
	return {
		name: safeText(name),
		input: inputText(usage),
		output: `输出 ${tokenText(usage.output)}`,
		cost: cost > 0 ? costText(cost) : "价格未知",
		sortCost: cost,
		sortTokens: tokensOf(usage),
	};
}

/**
 * 一本账本的各行：模型按"厂商/模型"（账本的键），工具写"工具 名字"；token 和费用都是 0 的不列。
 * 按费用从高到低排，费用一样按 token 数，再一样按名字。
 */
function rowsOf(usage: UsageState | undefined): Row[] {
	const rows = [
		...Object.entries(usage?.models ?? {}).map(([key, item]) => rowOf(key, item)),
		...Object.entries(usage?.tools ?? {}).map(([key, item]) => rowOf(`工具 ${key}`, item)),
	];
	return rows
		.filter((row) => row.sortTokens > 0 || row.sortCost > 0)
		.sort(
			(a, b) =>
				b.sortCost - a.sortCost || b.sortTokens - a.sortTokens || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
		);
}

/** 用空格补到 width 列，按终端里的显示宽度算（汉字占两列）。 */
function pad(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

/**
 * /usage 面板的各行：先是"本对话 #41"和它的各项，再是"所有对话合计"和它的各项，没有用量的一块写"还没有用量"。
 * 每项一行，名字、输入、输出、费用四列，两块一起对齐。current 是当前对话的账本，total 是所有对话的合计。
 */
export function usageLines(conversationId: number, current: UsageState | undefined, total: UsageState): string[] {
	const blocks: readonly (readonly [string, readonly Row[]])[] = [
		[`本对话 #${conversationId}`, rowsOf(current)],
		["所有对话合计", rowsOf(total)],
	];
	const rows = blocks.flatMap(([, items]) => items);
	const width = (pick: (row: Row) => string) => Math.max(0, ...rows.map((row) => visibleWidth(pick(row))));
	const nameWidth = width((row) => row.name);
	const inputWidth = width((row) => row.input);
	const outputWidth = width((row) => row.output);
	const lines: string[] = [];
	for (const [title, items] of blocks) {
		lines.push(title);
		if (items.length === 0) lines.push("  还没有用量");
		for (const row of items) {
			lines.push(
				`  ${pad(row.name, nameWidth)}   ${pad(row.input, inputWidth)}   ${pad(row.output, outputWidth)}   ${row.cost}`,
			);
		}
	}
	return lines;
}
