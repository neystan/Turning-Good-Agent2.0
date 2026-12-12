// /tasks 面板里的文字（阶段文档 B-8 的 6.3）：所有对话里还在等的定时任务、还在跑的后台命令、正在干活的子 agent，
// 按为哪个对话干活分组。数据来自后端的 tasks 请求，只把它变成文字，不碰终端。
import { visibleWidth } from "@earendil-works/pi-tui";
import type { ResultValue, TaskItem } from "../../protocol/messages.ts";
import { durationText } from "../../shared/time-parts.ts";
import { padColumn } from "./info-panel.ts";
import { localTimeText, safeText } from "./render.ts";

/** 一样都没有时的那一行。 */
export const NO_TASKS_TEXT = "现在没有在等的定时任务、在跑的后台命令和在干活的子 agent。";

/** 一项写成三段：种类和编号、状态（下次什么时候、跑了或做了多久）、内容。 */
type Cells = readonly [string, string, string];

/**
 * 一项的三段。时间按这台电脑的时区写，"跑了""做了"按回应里后端的 now 算。cron、内容、命令、消息来自后端，先去掉控制序列。
 * - 定时任务：`定时任务 s5200`、`周期 0 9 * * *  下次 12-13 周日 09:00`（一次性的是`只一次  12-12 周六 15:00`，
 *   到点了还没送完的是"到点了，正在送出"）、内容；
 * - 后台命令：`后台命令 b5300`、`跑了 12 分（最多 30 分）`、命令；
 * - 子 agent：`子 agent a5400`、`做了 3 分`、它手上那条消息。
 */
function cellsOf(item: TaskItem, now: number): Cells {
	switch (item.kind) {
		case "schedule": {
			const kind = item.recurring ? `周期 ${safeText(item.cron)}` : "只一次";
			const time = localTimeText(item.next);
			const when = item.delivering ? "到点了，正在送出" : item.recurring ? `下次 ${time}` : time;
			return [`定时任务 ${item.id}`, `${kind}  ${when}`, safeText(item.content)];
		}
		case "command":
			return [
				`后台命令 ${item.id}`,
				`跑了 ${durationText(now - item.startedAt)}（最多 ${durationText(item.timeoutSeconds * 1000)}）`,
				safeText(item.command),
			];
		case "subagent":
			return [`子 agent ${item.id}`, `做了 ${durationText(now - item.since)}`, safeText(item.message)];
	}
}

/**
 * /tasks 面板的各行：每组先是组头 `#41 标题`（标题和 /list 的一样，没有消息时写"（还没有消息）"），下面每项一行，
 * 缩进两格，三段之间空两格，前两段在所有组里一起对齐。后端已经按 /list 的先后排好组、组里排好项。一样都没有时只有一行说明。
 */
export function tasksLines(result: ResultValue["tasks"]): string[] {
	if (result.groups.length === 0) return [NO_TASKS_TEXT];
	const groups = result.groups.map((group) => ({
		header: `#${group.conversationId} ${group.title === "" ? "（还没有消息）" : safeText(group.title)}`,
		rows: group.tasks.map((item) => cellsOf(item, result.now)),
	}));
	const rows = groups.flatMap((group) => group.rows);
	const kindWidth = Math.max(0, ...rows.map(([kind]) => visibleWidth(kind)));
	const statusWidth = Math.max(0, ...rows.map(([, status]) => visibleWidth(status)));
	return groups.flatMap(({ header, rows: items }) => [
		header,
		...items.map(
			([kind, status, text]) => `  ${padColumn(kind, kindWidth)}  ${padColumn(status, statusWidth)}  ${text}`,
		),
	]);
}
