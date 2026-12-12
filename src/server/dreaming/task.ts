// B-10：所有主对话共用一个整理模型和一份后台调度。进度按对话编号分开，和客户端当前看的对话无关。
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineTask, type Harness, type ModelRef, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { latestEntries } from "../memory/history.ts";
import { nextRun, SYSTEM_TIME_ZONE } from "../schedule/cron.ts";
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
 * 临时文件或索引故障保留同一轮断点，一分钟后再试。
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
			} catch {
				runtime.signal.throwIfAborted();
				runtime.report(new Error("记忆整理未完成，一分钟后从断点继续"));
				await runtime.sleepUntil(runtime.now() + 60_000, { phase: "wake", due }, context);
			}
		},
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

/** 首次启用时在同一次提交里记下起点、创建后台任务、保存模型。以后只换模型。 */
export function setDreamModel(harness: Harness, model: ModelRef, now: () => number): Promise<void> {
	return harness.commit(async (tx) => {
		const state = await tx.doc(DreamingDoc);
		if (state.model === undefined) {
			for (const { conversationId, latest } of await latestEntries(tx)) state.positions[conversationId] = latest;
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
