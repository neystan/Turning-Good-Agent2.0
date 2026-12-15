// B-10：所有主对话共用一个整理模型和一份后台调度。进度按对话编号分开，和客户端当前看的对话无关。
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	defineExtension,
	defineTask,
	type Extension,
	type Harness,
	hook,
	type ModelRef,
	ROOT_CONVERSATION_ID,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { latestEntries } from "../memory/history.ts";
import { nextRun, SYSTEM_TIME_ZONE } from "../schedule/cron.ts";
import { errorCode } from "../text-file.ts";
import { type Checkpoint, type Hooks, runDreaming, type Services } from "./run.ts";
import { DreamingDoc } from "./state.ts";
export { DreamingDoc };

/** 整理任务的种类名。 */
const DREAMING_KIND = "tga.dreaming";
/** 记忆整理的扩展名。 */
export const DREAMING_EXTENSION = "tga-dreaming";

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
	name: DREAMING_KIND,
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

/**
 * 记忆整理的扩展 tga-dreaming：整理任务和给它后端服务的钩子。整理任务建在 #1 上，任务按它所在的对话选用的扩展找钩子；
 * #1 是 Router，只选用 Router 的扩展和这一个（harness.ts 的 ROUTER_SELECTION，阶段文档 C-1）。
 * services 在 Harness 打开以后才拿得到，整理任务醒来时才调用它。
 */
export function dreamingExtension(services: () => Services): Extension<ToolRegistration> {
	return defineExtension<ToolRegistration>({
		name: DREAMING_EXTENSION,
		tasks: [dreamingTask],
		hooks: [hook(dreamingTask, { services })],
	});
}

/**
 * 首次启用时在同一次提交里记下起点、创建后台任务、保存模型。关闭后保留唯一任务，重新启用只重设起点。
 * 每次选模型都核对还有没有没结束的整理任务，没有就在这次提交里补建一条（全仓审阅第 7 项）：任务连续异常退出
 * 达到 pi 的重启上限会被结束，只凭“启用过”推断它还在的话，之后怎么选模型都不会再整理。进度、待办和没写完的
 * 清单都在 DreamingDoc 里，补建的任务接着用。
 */
export function setDreamModel(harness: Harness, model: ModelRef | null, now: () => number): Promise<void> {
	return harness.commit(async (tx) => {
		/** 有没有还没结束、也没被要求中止的整理任务。结束了的记录一直留着，整理任务一共没几条，全部翻一遍。 */
		async function hasLiveTask(): Promise<boolean> {
			let cursor: Parameters<typeof tx.scanTasks>[2];
			do {
				const page = await tx.scanTasks({ kind: DREAMING_KIND, abortRequested: false }, 50, cursor);
				if (page.items.some((task) => task.state.status !== "terminal")) return true;
				cursor = page.next;
			} while (cursor !== undefined);
			return false;
		}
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
		}
		if (!(await hasLiveTask()))
			await tx.createTask(
				dreamingTask,
				{ firstDue: nextWake(now()) },
				{
					conversationId: ROOT_CONVERSATION_ID,
					ownership: { kind: "conversation" },
					background: true,
				},
			);
		state.model = model;
	}, BACKGROUND_CONTEXT);
}
