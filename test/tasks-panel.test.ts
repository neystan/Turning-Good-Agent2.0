import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { localTimeText } from "../src/cli/ui/render.ts";
import { NO_TASKS_TEXT, tasksLines } from "../src/cli/ui/tasks-panel.ts";
import type { ResultValue } from "../src/protocol/messages.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** 后端的时钟：2026-12-12 06:00（UTC）。 */
const NOW = Date.UTC(2026, 11, 12, 6, 0);

/** 一行里 word 前面的文字在终端里占几列：用来检查各段对齐。 */
function columnOf(line: string, word: string): number {
	const at = line.indexOf(word);
	expect(at, `${line} 里没有 ${word}`).toBeGreaterThanOrEqual(0);
	return visibleWidth(line.slice(0, at));
}

describe("/tasks 的面板（阶段文档 B-8 的 6.3）", () => {
	it("每组先是组头，下面每项一行：种类和编号、状态、内容；时间按这台电脑的时区写，用时按后端的 now 算；前两段在所有组里对齐，列宽按所有组里最宽的算", () => {
		const result: ResultValue["tasks"] = {
			now: NOW,
			groups: [
				{
					conversationId: 41,
					title: "帮我比较一下三家公司的车险……",
					tasks: [
						{
							kind: "schedule",
							id: "s5200",
							recurring: true,
							cron: "0 9 * * *",
							next: NOW + 3 * HOUR,
							delivering: false,
							content: "给用户写今天的简报",
						},
						{
							kind: "command",
							id: "b53000",
							startedAt: NOW - 12 * MINUTE - 30_000,
							timeoutSeconds: 7200,
							command: "python train.py --epochs 50",
						},
						{ kind: "subagent", id: "a5400", since: NOW - 3 * MINUTE, message: "查三家公司家用车的车险报价" },
					],
				},
				{
					conversationId: 12,
					title: "",
					tasks: [
						{
							kind: "schedule",
							id: "s5210",
							recurring: false,
							cron: "0 15 12 12 *",
							next: NOW + 9 * HOUR,
							delivering: false,
							content: "提醒用户给房东打电话。",
						},
						{
							kind: "schedule",
							id: "s5211",
							recurring: true,
							cron: "*/15 8-18 * * 1-5",
							next: NOW,
							delivering: true,
							content: "到点的那个",
						},
					],
				},
			],
		};
		const lines = tasksLines(result);
		expect(lines).toHaveLength(7);
		expect(lines[0]).toBe("#41 帮我比较一下三家公司的车险……");
		const escaped = (text: string) => text.replace(/[*]/gu, "\\*");
		expect(lines[1]).toMatch(
			new RegExp(
				`^ {2}定时任务 s5200 +周期 ${escaped("0 9 * * *")} {2}下次 ${localTimeText(NOW + 3 * HOUR)} +给用户写今天的简报$`,
				"u",
			),
		);
		expect(lines[2]).toMatch(
			/^ {2}后台命令 b53000 {2}跑了 12 分 30 秒（最多 2 小时） +python train\.py --epochs 50$/u,
		);
		expect(lines[3]).toMatch(/^ {2}子 agent a5400 +做了 3 分 +查三家公司家用车的车险报价$/u);
		expect(lines[4]).toBe("#12 （还没有消息）");
		expect(lines[5]).toMatch(
			new RegExp(`^ {2}定时任务 s5210 +只一次 {2}${localTimeText(NOW + 9 * HOUR)} +提醒用户给房东打电话。$`, "u"),
		);
		expect(lines[6]).toMatch(/^ {2}定时任务 s5211 +周期 \*\/15 8-18 \* \* 1-5 {2}到点了，正在送出 {2}到点的那个$/u);
		// 时间的写法：月-日 星期 时:分。
		expect(localTimeText(NOW)).toMatch(/^\d{2}-\d{2} 周[一二三四五六日] \d{2}:\d{2}$/u);
		// 状态和内容两段在所有组里对齐：编号最长的（b53000）定第一段的宽，第二组的周期定第二段的宽。
		const rows = [lines[1], lines[2], lines[3], lines[5], lines[6]] as string[];
		const statuses = ["周期 0 9", "跑了", "做了", "只一次", "周期 */15"];
		const contents = ["给用户写今天的简报", "python train.py", "查三家公司", "提醒用户", "到点的那个"];
		expect(new Set(rows.map((row, i) => columnOf(row, statuses[i] as string))).size).toBe(1);
		expect(new Set(rows.map((row, i) => columnOf(row, contents[i] as string))).size).toBe(1);
	});

	it("一样都没有时只有一行说明", () => {
		expect(tasksLines({ now: NOW, groups: [] })).toEqual([NO_TASKS_TEXT]);
	});

	it("来自后端的文字去掉控制序列：标题、cron、内容、命令、消息", () => {
		const lines = tasksLines({
			now: NOW,
			groups: [
				{
					conversationId: 7,
					title: "标题\x1b]0;改窗口标题\x07",
					tasks: [
						{
							kind: "schedule",
							id: "s1",
							recurring: true,
							cron: "0 9 * * *\x1b[2J",
							next: NOW,
							delivering: false,
							content: "内容\x1b[31m红\x1b[39m",
						},
						{ kind: "command", id: "b2", startedAt: NOW, timeoutSeconds: 60, command: "echo\x1b[2J hi" },
						{ kind: "subagent", id: "a3", since: NOW, message: "消息\x1b]52;c;Zm9v\x07" },
					],
				},
			],
		});
		for (const line of lines) expect(line).not.toContain("\x1b");
		expect(lines[0]).toBe("#7 标题");
		expect(lines[2]).toMatch(/跑了 不到 1 秒（最多 1 分）/u);
	});
});
