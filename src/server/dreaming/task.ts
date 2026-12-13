// B-10：所有主对话共用一个整理模型和一份后台调度。进度按对话编号分开，和客户端当前看的对话无关。
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineTask, type Harness, type ModelRef, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { latestEntries } from "../memory/history.ts";
import { nextRun, SYSTEM_TIME_ZONE } from "../schedule/cron.ts";
import { errorCode } from "../text-file.ts";
import { type Checkpoint, type Hooks, runDreaming } from "./run.ts";
import { DreamingDoc } from "./state.ts";
export { DreamingDoc };

/** 按系统时区找严格晚于给定时刻的下一个凌晨 3 点。 */
function nextWake(after: number): number {
	const due = nextRun("0 3 * * *", SYSTEM_TIME_ZONE, after);
	if (due === undefined) throw new Error("算不出记忆整理的下次时间");
	return due;
}

/**
 * 第一次先睡到启用时算出的时间。重启错过多天时只醒一次，时钟往回拨时也不再安排同一个时间。
 * 每份清单写入或更新索引中断后按分钟恢复三次。仍未成功就保留清单，等次日再恢复。
 */
export const dreamingTask = defineTask<{ firstDue: number }, Checkpoint, null, Hooks>({
	name: "tga.dreaming",
	version: 1,
	initial: ({ firstDue }) => ({ phase: "wait", due: firstDue }),
	phases: {
		wait: (task, runtime, context) => {
			const { due } = task.state.checkpoint;
			return runtime.sleepUntil(due, { phase: "wake", due }, context);
		},
		wake: async (task, runtime, context) => {
			const { due } = task.state.checkpoint;
			try {
				await runDreaming(runtime, due, context, nextWake);
			} catch (error) {
				runtime.signal.throwIfAborted();
				const now = runtime.now();
				let soon = false;
				// 次数随清单一起保存和移除。简报等其他故障不占用下一份清单的重试次数。
				await runtime.commit(async (tx) => {
					const writing = (await tx.doc(DreamingDoc)).active?.writing;
					if (writing && (writing.retries ?? 0) < 3) {
						writing.retries = (writing.retries ?? 0) + 1;
						soon = true;
					}
					return {
						status: "sleeping",
						until: soon ? now + 60_000 : nextWake(now),
						checkpoint: { phase: "wake", due },
					};
				}, context);
				runtime.report(
					new Error(`记忆整理未完成（${errorCode(error)}），${soon ? "一分钟后" : "下次唤醒时"}从断点继续`),
				);
			}
		},
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

/** 首次启用时在同一次提交里记下起点、创建后台任务、保存模型。关闭后保留唯一任务，重新启用只重设起点。 */
export function setDreamModel(harness: Harness, model: ModelRef | null, now: () => number): Promise<void> {
	return harness.commit(async (tx) => {
		const state = await tx.doc(DreamingDoc);
		if (model === null) {
			if (!state.model) return;
			delete state.model;
			delete state.pending;
			state.positions = {};
			state.epoch = (state.epoch ?? 0) + 1;
			// 已经持久化的写入清单必须能继续完成。
			if (!state.active?.writing) delete state.active;
			return;
		}
		if (state.model === undefined) {
			for (const { conversationId, latest } of await latestEntries(tx)) state.positions[conversationId] = latest;
			if (!state.epoch)
				await tx.createTask(
					dreamingTask,
					{ firstDue: nextWake(now()) },
					{
						conversationId: ROOT_CONVERSATION_ID,
						ownership: { kind: "conversation" },
						background: true,
					},
				);
		}
		state.model = model;
	}, BACKGROUND_CONTEXT);
}
