// 子对话（阶段文档 B-7 的 6.5）：记下派它的主对话的文档 tga.subagent、子对话所归的锚任务 tga.subagent-anchor，
// 以及按这个文档给子对话建执行环境的工厂（工作文件夹在主对话的文件夹里，浏览器用自己的）。
import type { Context } from "@earendil-works/chord";
import { type ConversationId, defineDoc, defineTask, type EnvTarget } from "@earendil-works/pi-durable";
import type { Execution, WorkspaceEnv } from "../execution-env.ts";

/** 子对话上的文档的内容：派它的主对话的编号。不是子对话的对话没有这个文档。 */
export type SubagentState = { parent?: number };

/**
 * 子对话上的 TGA 文档 tga.subagent：和子对话在同一次提交里写好，之后不变。执行环境的工厂靠它算工作文件夹，
 * subagent 工具靠它认出是不是这个对话派出的。分叉出来的对话不带（fork: initial）。
 */
export const SubagentDoc = defineDoc<SubagentState>({
	kind: "tga.subagent",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: () => true,
});

/** 锚任务的种类。 */
export const ANCHOR_KIND = "tga.subagent-anchor";

/**
 * 锚任务：属于主对话、标成后台，建好马上结束；子对话归它。这样主对话的 Esc、空闲等待碰不到子对话，子对话忙也不会让主对话变忙
 * （pi-durable 示例 22 的做法，调研 6.1）。以 completed 结束不会连带中止子对话。
 */
export const anchorTask = defineTask<null, { phase: "done" }, null>({
	name: ANCHOR_KIND,
	version: 1,
	initial: () => ({ phase: "done" }),
	phases: {
		done: (_task, runtime, context) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context),
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

/**
 * 交给 Harness 的执行环境工厂（pi-durable 每次调用工具、每次准备请求前都调它）：读这个对话上的 tga.subagent，是子对话时
 * 按主对话的编号建执行环境（工作文件夹是主对话的文件夹里的 a<编号>/），不是时照旧。读到的结果按对话编号缓存在内存里：
 * 文档和子对话在同一次提交里建好、之后不变，没有文档的对话以后也不会有。
 */
export function subagentEnv(env: Execution["env"]): (target: EnvTarget, context: Context) => Promise<WorkspaceEnv> {
	const parents = new Map<ConversationId, ConversationId | null>();
	return async (target, context) => {
		const { conversationId } = target;
		let parent = parents.get(conversationId);
		if (parent === undefined) {
			const doc = await target.read.snapshot(SubagentDoc, conversationId, context);
			parent = doc?.parent === undefined ? null : (doc.parent as ConversationId);
			parents.set(conversationId, parent);
		}
		return parent === null ? env({ conversationId }) : env({ conversationId, parent });
	};
}
