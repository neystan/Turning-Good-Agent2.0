// 只读面板（阶段文档 B-8 的 6.4）：/usage 等命令在输入框的位置显示几行字，只看不操作；Esc 或回车关掉，行多了用 ↑↓ 翻。
import { type Component, Key, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { gray } from "./render.ts";

/** 一次最多显示几行，多了用 ↑↓ 翻。 */
export const INFO_ROWS = 15;

/** 用空格补到 width 列，按终端里的显示宽度算（汉字占两列）。面板里的文字对齐各列用（/usage、/tasks）。 */
export function padColumn(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

export type InfoPanelOptions = {
	/** 最后一行灰色说明的前半句（比如"费用是估算的"）；不给时只写翻页的说明和"Esc 关闭"。 */
	readonly note?: string;
	/** 按了 Esc 或回车。调用方负责关掉面板。 */
	close(): void;
};

/**
 * 只读面板：显示打开时给的几行字，打开期间不变。每行超过宽度时截断，末尾加"…"，不折行；
 * 超过 INFO_ROWS 行时一次显示 INFO_ROWS 行，↑↓ 翻一行，PageUp、PageDown 翻一屏。
 * 最后一行灰色：说明的前半句、翻页时显示到第几行，再是"Esc 关闭"。文字由调用方先去掉控制序列。
 */
export class InfoPanel implements Component {
	readonly #lines: readonly string[];
	readonly #options: InfoPanelOptions;
	/** 显示的第一行在 #lines 里的位置。 */
	#top = 0;

	/** 建好时从第一行显示起。 */
	constructor(lines: readonly string[], options: InfoPanelOptions) {
		this.#lines = lines;
		this.#options = options;
	}

	/** Esc、回车交给调用方关掉；↑↓ 翻一行，PageUp、PageDown 翻一屏；别的键不管。按键以后 pi-tui 自己会重画。 */
	handleInput(data: string): void {
		if (matchesKey(data, Key.escape) || matchesKey(data, Key.enter)) this.#options.close();
		else if (matchesKey(data, Key.up)) this.#scroll(-1);
		else if (matchesKey(data, Key.down)) this.#scroll(1);
		else if (matchesKey(data, Key.pageUp)) this.#scroll(-INFO_ROWS);
		else if (matchesKey(data, Key.pageDown)) this.#scroll(INFO_ROWS);
	}

	/** 这一屏的行（按宽度截断），加上最后一行灰色的说明。 */
	render(width: number): string[] {
		const total = this.#lines.length;
		const shown = this.#lines
			.slice(this.#top, this.#top + INFO_ROWS)
			.map((line) => truncateToWidth(line, width, "…"));
		const paging =
			total > INFO_ROWS
				? `第 ${this.#top + 1}–${Math.min(this.#top + INFO_ROWS, total)} 行，共 ${total} 行，↑↓ 翻看，`
				: "";
		return [...shown, truncateToWidth(gray(`${this.#options.note ?? ""}${paging}Esc 关闭`), width, "…")];
	}

	/** 没有缓存，什么都不用做。 */
	invalidate(): void {}

	/** 往下（正数）或往上（负数）翻 delta 行，翻不出头尾。 */
	#scroll(delta: number): void {
		const last = Math.max(0, this.#lines.length - INFO_ROWS);
		this.#top = Math.min(last, Math.max(0, this.#top + delta));
	}
}
