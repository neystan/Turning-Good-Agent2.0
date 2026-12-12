// /tasks（阶段文档 B-8 的 6.3）：在一次只读提交里读出所有对话里还在等的定时任务、还在跑的后台命令、正在干活的子 agent，
// 按任务所属的对话（就是它在替哪个对话干活）分组，带上对话的标题，组的先后和 /list 一样。只读，不写任何东西。
// 三种任务各自的读法在它们的模块里（定时任务、后台命令的上限、子 agent 的上限也用），这里只负责合起来。
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import type { ResultValue, TaskGroup, TaskItem } from "../protocol/messages.ts";
import { runningCommands } from "./background/bash.ts";
import { backgroundLabel } from "./background/command.ts";
import { summarizeConversation } from "./conversations.ts";
import { scheduleLabel } from "./schedule/task.ts";
import { liveSchedules } from "./schedule/tool.ts";
import { subagentLabel } from "./subagent/text.ts";
import { activeChildren } from "./subagent/tool.ts";

/** 内容、命令、消息最多送几个字（按码点数）：CLI 按终端宽度截断，不用送全文。 */
const PREVIEW_LIMIT = 200;

/** 一个对话名下的三种任务，各自排好序。 */
type Tasks = { schedules: TaskItem[]; commands: TaskItem[]; subagents: TaskItem[] };

/** 空白（包括换行）合成一个空格，去掉首尾空白；超过 PREVIEW_LIMIT 个字只留前面的，不加省略号（CLI 截断时会加）。 */
function preview(text: string): string {
	return [...text.replace(/\s+/gu, " ").trim()].slice(0, PREVIEW_LIMIT).join("");
}

/**
 * 读出所有对话里还没做完的后台的活（6.3）：
 * - 定时任务：还在等的（不是终态、不在结束途中、没被标中止），属于建它的对话，按下次的时间排；
 * - 后台命令：正在跑的、或者后端刚重启还没接着做的，属于起它的对话，按编号排；
 * - 子 agent：手上还有消息没答完的（还没结束的送信任务，按子对话合并），归派它的主对话，按开始的时间排。
 * 结束了的任务、闲着的子 agent 不列。now 是 Harness 的时钟，随回应送给 CLI 算"跑了多久""做了多久"。
 */
export function listTasks(harness: Harness, now: number): Promise<ResultValue["tasks"]> {
	return harness.commit(async (tx) => {
		const byConversation = new Map<ConversationId, Tasks>();
		/** 这个对话名下的任务，第一次用到时建好。 */
		const of = (conversationId: ConversationId): Tasks => {
			let tasks = byConversation.get(conversationId);
			if (tasks === undefined) {
				tasks = { schedules: [], commands: [], subagents: [] };
				byConversation.set(conversationId, tasks);
			}
			return tasks;
		};

		const schedules = (await liveSchedules(tx)).sort((a, b) => a.due - b.due || a.id - b.id);
		for (const item of schedules) {
			of(item.conversationId as ConversationId).schedules.push({
				kind: "schedule",
				id: scheduleLabel(item.id),
				recurring: item.recurring,
				cron: item.cron,
				next: item.due,
				delivering: item.delivering,
				content: preview(item.content),
			});
		}
		for (const item of await runningCommands(tx)) {
			of(item.conversationId as ConversationId).commands.push({
				kind: "command",
				id: backgroundLabel(item.id),
				startedAt: item.createdAt,
				timeoutSeconds: item.timeoutSeconds,
				command: preview(item.command),
			});
		}
		const subagents = (await activeChildren(tx)).sort(
			(a, b) => a.since - b.since || a.conversationId - b.conversationId,
		);
		for (const item of subagents) {
			of(item.parent).subagents.push({
				kind: "subagent",
				id: subagentLabel(item.conversationId),
				since: item.since,
				message: preview(item.message),
			});
		}

		// 组头的标题和先后和 /list 一样：最近有消息的对话在前。
		const rows: { group: TaskGroup; order: number }[] = [];
		for (const [conversationId, tasks] of byConversation) {
			const { summary, order } = await summarizeConversation(tx, conversationId);
			rows.push({
				order,
				group: {
					conversationId,
					title: summary.title,
					tasks: [...tasks.schedules, ...tasks.commands, ...tasks.subagents],
				},
			});
		}
		rows.sort((a, b) => b.order - a.order);
		return { now, groups: rows.map((row) => row.group) };
	}, BACKGROUND_CONTEXT);
}
