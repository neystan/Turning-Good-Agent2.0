import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { INFO_ROWS, InfoPanel } from "../src/cli/ui/info-panel.ts";

/** 测试里用到的按键。 */
const KEY = { esc: "\x1b", enter: "\r", up: "\x1b[A", down: "\x1b[B", pageUp: "\x1b[5~", pageDown: "\x1b[6~" };

/** 面板按 width 渲染后的各行，去掉颜色；同时检查每行都不超过宽度。 */
function shown(panel: InfoPanel, width = 80): string[] {
	const lines = panel.render(width);
	for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
	return lines.map((line) => stripTerminalSequences(line));
}

describe("只读面板（阶段文档 B-8 的 6.4）", () => {
	it("行不多时全部显示，最后一行灰色写说明和 Esc 关闭；每行超过宽度时截断，加…", () => {
		const panel = new InfoPanel(["第一行", "很长".repeat(30)], { note: "费用是估算的。", close: vi.fn() });
		const lines = shown(panel, 30);
		expect(lines).toHaveLength(3);
		expect(lines[0]).toBe("第一行");
		expect(lines[1]).toMatch(/^(很长)+很?…$/u);
		expect(lines[2]).toBe("费用是估算的。Esc 关闭");
		// 说明是灰色的。
		expect(panel.render(30)[2]).toContain("\x1b[38;5;8m");
		expect(shown(new InfoPanel(["一行"], { close: vi.fn() }))).toEqual(["一行", "Esc 关闭"]);
		// 正好 15 行时一屏放得下，不写翻页。
		const full = Array.from({ length: INFO_ROWS }, (_, i) => `第 ${i + 1} 行`);
		expect(shown(new InfoPanel(full, { close: vi.fn() }))).toEqual([...full, "Esc 关闭"]);
	});

	it(`超过 ${INFO_ROWS} 行时一次显示 ${INFO_ROWS} 行：↑↓ 翻一行，PageUp、PageDown 翻一屏，翻不出头尾；说明里写显示到第几行`, () => {
		const lines = Array.from({ length: 32 }, (_, i) => `第 ${i + 1} 行`);
		const panel = new InfoPanel(lines, { close: vi.fn() });
		expect(shown(panel)).toEqual([...lines.slice(0, INFO_ROWS), "第 1–15 行，共 32 行，↑↓ 翻看，Esc 关闭"]);

		panel.handleInput(KEY.up);
		expect(shown(panel)[0]).toBe("第 1 行");
		panel.handleInput(KEY.down);
		expect(shown(panel)[0]).toBe("第 2 行");
		expect(shown(panel).at(-1)).toBe("第 2–16 行，共 32 行，↑↓ 翻看，Esc 关闭");
		panel.handleInput(KEY.up);
		expect(shown(panel)[0]).toBe("第 1 行");
		panel.handleInput(KEY.down);

		panel.handleInput(KEY.pageDown);
		expect(shown(panel)[0]).toBe("第 17 行");
		// 最后一屏是第 18 到 32 行，再往下翻不动。
		panel.handleInput(KEY.pageDown);
		panel.handleInput(KEY.down);
		expect(shown(panel)).toEqual([...lines.slice(17), "第 18–32 行，共 32 行，↑↓ 翻看，Esc 关闭"]);

		panel.handleInput(KEY.pageUp);
		expect(shown(panel)[0]).toBe("第 3 行");
		panel.handleInput(KEY.pageUp);
		expect(shown(panel)[0]).toBe("第 1 行");
	});

	it("Esc、回车交给调用方关掉；别的键不管", () => {
		const close = vi.fn();
		const panel = new InfoPanel(["一行"], { close });
		panel.handleInput("a");
		panel.handleInput(KEY.down);
		expect(close).not.toHaveBeenCalled();
		panel.handleInput(KEY.esc);
		panel.handleInput(KEY.enter);
		expect(close).toHaveBeenCalledTimes(2);
	});
});
