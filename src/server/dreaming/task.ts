// B-10 第 1 步：所有主对话共用一个整理模型和一份后台调度。进度按对话编号分开，和客户端当前看的对话无关。
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	type Cursor,
	defineDoc,
	defineTask,
	type Harness,
	type ModelRef,
	ROOT_CONVERSATION_ID,
	type Tx,
} from "@earendil-works/pi-durable";
import { nextRun, SYSTEM_TIME_ZONE } from "../schedule/cron.ts";

/** 整理模型只存厂商和模型编号。每个主对话记录已读到的条目编号，没记录的从 0 开始。 */
type DreamingState = { model?: ModelRef; positions: Record<string, number> };

/** 首次选模型时才创建，读取列表用 snapshot，不会启用整理。 */
export const DreamingDoc = defineDoc<DreamingState>({
	kind: "tga.dreaming",
	version: 1,
	scope: "session",
	initial: () => ({ positions: {} }),
	checkpointWhen: () => true,
});

/** 取每个主对话此刻的末尾，不读消息正文。子 agent 的对话有归属，不参与整理。 */
async function workerPositions(tx: Tx): Promise<Record<string, number>> {
	const positions: Record<string, number> = {};
	let cursor: Cursor | undefined;
	do {
		const page = await tx.scanConversations({}, 100, cursor);
		for (const { id, owner } of page.items) {
			if (owner === undefined) positions[id] = (await tx.latestEntryId(id)) ?? 0;
		}
		cursor = page.next;
	} while (cursor !== undefined);
	return positions;
}

/** 按系统时区找严格晚于给定时刻的下一个凌晨 3 点。 */
function nextWake(after: number): number {
	const due = nextRun("0 3 * * *", SYSTEM_TIME_ZONE, after);
	if (due === undefined) throw new Error("算不出记忆整理的下次时间");
	return due;
}

type Checkpoint = { phase: "wait"; due: number } | { phase: "wake"; due: number };

/**
 * 第一次先睡到启用时算出的时间。重启错过多天时只醒一次，时钟往回拨时也不再安排同一个时间。
 * 本步只接通唤醒，不向对话送消息，也不推进尚未提取的原话进度。
 */
export const dreamingTask = defineTask<{ firstDue: number }, Checkpoint, null>({
	name: "tga.dreaming",
	version: 1,
	initial: ({ firstDue }) => ({ phase: "wait", due: firstDue }),
	phases: {
		wait: (task, runtime, context) => {
			const { due } = task.state.checkpoint;
			return runtime.sleepUntil(due, { phase: "wake", due }, context);
		},
		wake: (task, runtime, context) => {
			const due = nextWake(Math.max(runtime.now(), task.state.checkpoint.due));
			return runtime.sleepUntil(due, { phase: "wake", due }, context);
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
			state.positions = await workerPositions(tx);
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
