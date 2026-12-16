// 工具 subagent（阶段文档 B-7 的 6.4）：派子 agent（spawn）、给它发消息（send）、停下它（stop）。说明用英文（和其他工具一样），
// 给模型的结果和报错用中文。子 agent 的回答由送信任务（relay.ts）送回主对话。
import type { Context } from "@earendil-works/chord";
import {
	type ConversationId,
	configure,
	defineTool,
	LiveDoc,
	type ToolExecutionApi,
	type ToolExecutionResult,
	type Tx,
} from "@earendil-works/pi-durable";
import { num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { SubagentDetails } from "../../protocol/details.ts";
import { durationText } from "../../shared/time-parts.ts";
import { MAX_TIMEOUT } from "../background/bash.ts";
import { subagentLabel } from "../header-line.ts";
import { RELAY_KIND, type RelayInput, type RelayTask } from "../relay.ts";
import { anchorTask, SubagentDoc } from "./child.ts";
import { previewOf, subagentInstructions } from "./text.ts";

/** 同一个对话里同时在干活的子 agent 最多几个。 */
export const SUBAGENT_LIMIT = 10;
/** 每条消息没给 timeout 时最多做多少秒：30 分钟。 */
const DEFAULT_TIMEOUT = 1800;
/** timeout 的上限（秒）：2 小时。 */
const MAX_SUBAGENT_TIMEOUT = 7200;
/** 子对话里去掉的工具（6.5）：子 agent 不能记笔记、改 TGA.md、建定时任务、再派子 agent。 */
export const REMOVED_TOOLS: readonly string[] = ["note", "edit_tga_md", "schedule", "subagent"];
/** 分页扫任务记录时每页多少条。 */
const PAGE_SIZE = 100;

/** subagent 的说明（6.4）。其中的要求只是提示词里的约束，不是防线。B-7 第 4 步定稿。 */
const SUBAGENT_DESCRIPTION = `Delegate work to a subagent that runs in the background, so this conversation is not tied up. Use it for long, multi-step work, or for research that needs reading many sources (for several directions, spawn several at once). Do simple, quick things yourself: every subagent makes its own model requests and costs more.
spawn: start a subagent on task. It does not see this conversation, so write the task to stand on its own: the background, what to do, and what to hand back; for long results, ask it to write them to a file. The subagent works in its own folder a<ID>/ inside your working folder, and the files it writes are there. When the task mentions your files, give their paths: its relative paths start from a<ID>/, so your files are under ../.
Its answer arrives as a user message that starts, right after its timestamp, with a header such as "［子 agent a5400 回答了：…］", followed by its final answer. The backend sends it, not the user, and the user may not read it: tell the user what matters in it, in your own words. Do not poll or sleep to wait for it: if there is nothing else to do, end your turn.
send: send a follow-up message to a subagent you spawned; it remembers its earlier work, and its answer arrives the same way. stop: stop what a subagent is doing; no message arrives for the work it stopped.
Each message gets at most ${DEFAULT_TIMEOUT / 60} minutes by default (set timeout, up to ${MAX_SUBAGENT_TIMEOUT} seconds); when the time is up, the subagent is stopped and you get what it said last. At most ${SUBAGENT_LIMIT} subagents of this conversation can be working at a time.
Arguments: spawn needs task; send needs id and message; stop needs id. IDs look like a5400.`;

/** 每个动作缺参数时的说明。 */
const SUBAGENT_USAGE = {
	spawn: `派（spawn）要给 task：交给子 agent 的任务，写得单独能看懂；timeout 选填（秒，默认 ${DEFAULT_TIMEOUT}，最多 ${MAX_SUBAGENT_TIMEOUT}）`,
	send: `发（send）要给 id 和 message：id 是子 agent 的编号（比如 a5400），message 是要发给它的话；timeout 选填（秒，默认 ${DEFAULT_TIMEOUT}，最多 ${MAX_SUBAGENT_TIMEOUT}）`,
	stop: "停（stop）要给 id：子 agent 的编号（比如 a5400）",
} as const;

/** 一个在干活的子 agent：子对话的编号、派它的主对话，它手上最早的一条消息（原文）和送出的时间。 */
export type Active = {
	readonly conversationId: ConversationId;
	readonly parent: ConversationId;
	readonly message: string;
	readonly since: number;
};

/** 一段给模型的文字。 */
function text(value: string) {
	return [{ type: "text" as const, text: value }];
}

/**
 * 在提交里扫出在干活的子 agent：还没结束（pending、running）的送信任务，按送去的子对话合并，每个子对话取最早的那条。
 * 给了 conversationId 时只看这个对话派出的（工具的上限和"发""停"的检查），不给时看所有对话的（/tasks，server/tasks.ts）。
 * 送信任务属于收回答的对话，就是派它的主对话（parent）。闲着的子 agent 没有这样的任务，不算。
 * 结束了的任务记录一直留着，按状态查就不用每次都翻一遍。
 * 要排在这次提交的第一次写之前：pi-durable 不许写了以后再读表（ReadAfterWrite）。
 */
export async function activeChildren(tx: Tx, conversationId?: ConversationId): Promise<Active[]> {
	const found = new Map<ConversationId, Active>();
	const scope = conversationId === undefined ? {} : { conversationId };
	for (const status of ["pending", "running"] as const) {
		let cursor: Parameters<Tx["scanTasks"]>[2];
		do {
			const page = await tx.scanTasks({ ...scope, kind: RELAY_KIND, status }, PAGE_SIZE, cursor);
			for (const record of page.items) {
				const input = record.input as unknown as RelayInput;
				const known = found.get(input.target);
				if (known === undefined || input.createdAt < known.since) {
					found.set(input.target, {
						conversationId: input.target,
						parent: record.conversationId,
						message: input.message,
						since: input.createdAt,
					});
				}
			}
			cursor = page.next;
		} while (cursor !== undefined);
	}
	return [...found.values()].sort((a, b) => a.conversationId - b.conversationId);
}

/** 满了时的出错说明：列出在干活的每一个的编号、做了多久和手上那条消息的开头。 */
function limitText(active: readonly Active[], now: number): string {
	return [
		`这个对话同时在干活的子 agent 最多 ${SUBAGENT_LIMIT} 个，现在已经有 ${active.length} 个：`,
		...active.map(
			(item) =>
				`- ${subagentLabel(item.conversationId)}（做了 ${durationText(now - item.since)}）${previewOf(item.message)}`,
		),
		"等其中一个做完，或者用 stop 停掉不用的，再派新的。",
	].join("\n");
}

/** 每条消息的时限（秒）：没给按 1800，超过 7200 按 7200；不是正数时出错。 */
function timeoutOf(timeout: number | undefined): number {
	if (timeout === undefined) return DEFAULT_TIMEOUT;
	if (!(Number.isFinite(timeout) && timeout > 0)) throw new Error("timeout 要是正数（秒）");
	return Math.min(timeout, MAX_SUBAGENT_TIMEOUT);
}

/** 送信任务的输入：截止时间按现在加时限算好，存进任务，重启以后照它算剩下的时间。 */
function relayInput(
	target: ConversationId,
	replyTo: ConversationId,
	message: string,
	now: number,
	timeoutSeconds: number,
): RelayInput {
	return { target, replyTo, message, createdAt: now, deadline: now + timeoutSeconds * 1000 };
}

/** 送信任务和锚任务都属于发起的对话、标成后台：对话的 Esc、空闲等待碰不到它们。 */
const BACKGROUND = { ownership: { kind: "conversation" }, background: true } as const;

/**
 * 认出这个对话派出的子 agent：编号写成 a5400，也收 5400；那个对话上的 tga.subagent 记的主对话要是这个对话。否则出错。
 */
async function ownChild(given: string, api: ToolExecutionApi, context: Context): Promise<ConversationId> {
	const match = /^a?(\d{1,15})$/iu.exec(given.trim());
	const childId = match === null ? undefined : (Number(match[1]) as ConversationId);
	if (childId !== undefined) {
		const doc = await api.snapshot(SubagentDoc, childId, context);
		if (doc?.parent === api.conversationId) return childId;
	}
	throw new Error(`找不到这个对话派出的子 agent ${childId === undefined ? given.trim() : subagentLabel(childId)}`);
}

/** subagent 收到的参数。 */
type SubagentArgs = {
	readonly action: "spawn" | "send" | "stop";
	readonly task?: string;
	readonly id?: string;
	readonly message?: string;
	readonly timeout?: number;
};

/**
 * 派（6.4）：在一次提交里先数在干活的子 agent（满 10 个出错，不排队），再建锚任务、建归它的子对话（pi-durable 复制主对话
 * 已存的模型）、去掉子对话的几个工具并加上子 agent 的说明、写 tga.subagent，最后建送信任务把 task 送进子对话。
 */
async function spawn(
	args: SubagentArgs,
	api: ToolExecutionApi,
	context: Context,
	relay: RelayTask,
): Promise<ToolExecutionResult> {
	const task = args.task?.trim();
	if (task === undefined || task === "") throw new Error(SUBAGENT_USAGE.spawn);
	const timeoutSeconds = timeoutOf(args.timeout);
	const now = api.now();
	const removed = api.registry
		.tools()
		.filter(({ tool }) => REMOVED_TOOLS.includes(tool.name))
		.map(({ tool }) => tool);
	const childId = await api.commit(async (tx) => {
		const active = await activeChildren(tx, api.conversationId);
		if (active.length >= SUBAGENT_LIMIT) throw new Error(limitText(active, now));
		if (context.abortSignal?.aborted) throw new Error("已中止");
		const anchor = await tx.createTask(anchorTask, null, BACKGROUND);
		const child = await tx.createConversation({ ownership: { kind: "task", taskId: anchor } });
		await configure(tx, child.id, {
			tools: { remove: removed },
			instructions: subagentInstructions(subagentLabel(child.id), MAX_TIMEOUT / 60),
		});
		const doc = await tx.doc(SubagentDoc, child.id);
		doc.parent = api.conversationId;
		await tx.createTask(relay, relayInput(child.id, api.conversationId, task, now, timeoutSeconds), BACKGROUND);
		return child.id;
	}, context);
	const id = subagentLabel(childId);
	return {
		output: text(
			`派出了子 agent ${id}，最多做 ${durationText(timeoutSeconds * 1000)}；做完会收到一条以［子 agent ${id} …］开头的消息。`,
		),
		details: { action: "spawn", id, conversationId: childId } satisfies SubagentDetails,
	};
}

/**
 * 发（6.4）：id 要是这个对话派出的子 agent。在一次提交里先数在干活的子 agent（满 10 个、而且它不在其中时出错），
 * 再建送信任务把 message 送进子对话；子 agent 正在做事时插话。
 */
async function send(
	args: SubagentArgs,
	api: ToolExecutionApi,
	context: Context,
	relay: RelayTask,
): Promise<ToolExecutionResult> {
	const message = args.message?.trim();
	if (args.id === undefined || message === undefined || message === "") throw new Error(SUBAGENT_USAGE.send);
	const childId = await ownChild(args.id, api, context);
	const timeoutSeconds = timeoutOf(args.timeout);
	const now = api.now();
	await api.commit(async (tx) => {
		const active = await activeChildren(tx, api.conversationId);
		if (active.length >= SUBAGENT_LIMIT && !active.some((item) => item.conversationId === childId)) {
			throw new Error(limitText(active, now));
		}
		if (context.abortSignal?.aborted) throw new Error("已中止");
		await tx.createTask(relay, relayInput(childId, api.conversationId, message, now, timeoutSeconds), BACKGROUND);
	}, context);
	const id = subagentLabel(childId);
	return {
		output: text(`发给了子 agent ${id}，回答会作为消息送回来。`),
		details: { action: "send", id, conversationId: childId } satisfies SubagentDetails,
	};
}

/**
 * 停（6.4）：id 要是这个对话派出的子 agent。它正在回答、或者还有送给它的消息没结果时，停下子对话：正在做的回答停下，
 * 收件箱里排着的消息撤掉；等着这些消息的送信任务收到"被中止"，不送回。都没有时说它现在没在做事。
 */
async function stop(args: SubagentArgs, api: ToolExecutionApi, context: Context): Promise<ToolExecutionResult> {
	if (args.id === undefined) throw new Error(SUBAGENT_USAGE.stop);
	const childId = await ownChild(args.id, api, context);
	const id = subagentLabel(childId);
	const busy = (await api.snapshot(LiveDoc, childId, context))?.run !== undefined;
	const waiting = await api.commit(
		async (tx) => (await activeChildren(tx, api.conversationId)).some((item) => item.conversationId === childId),
		context,
	);
	if (!busy && !waiting) {
		return {
			output: text(`子 agent ${id} 现在没在做事。`),
			details: { action: "stop", id, conversationId: childId, stopped: false } satisfies SubagentDetails,
		};
	}
	const handle = await api.conversation(childId, context);
	if (handle === undefined) throw new Error(`找不到这个对话派出的子 agent ${id}`);
	await handle.abort(context);
	return {
		output: text(`停了子 agent ${id}。`),
		details: { action: "stop", id, conversationId: childId, stopped: true } satisfies SubagentDetails,
	};
}

/**
 * 建 subagent 工具（6.4）。按顺序执行；不声明可以重跑：后端在调用中途退出后不重跑，模型得到"被中断"。
 * relay 是送信任务的定义（派、发都要建它）。
 */
export function createSubagentTool(relay: RelayTask) {
	return defineTool({
		name: "subagent",
		description: SUBAGENT_DESCRIPTION,
		parameters: obj(
			{
				action: oneOf(["spawn", "send", "stop"], {
					description:
						"spawn: start a subagent on a task; send: send a follow-up message to one you spawned; stop: stop what it is doing",
				}),
				task: opt(str({ description: "For spawn: the task, written to stand on its own" })),
				id: opt(str({ description: "For send and stop: the subagent ID, such as a5400" })),
				message: opt(str({ description: "For send: the message" })),
				timeout: opt(
					num({
						description: `For spawn and send: seconds this message may take (optional, default ${DEFAULT_TIMEOUT}, maximum ${MAX_SUBAGENT_TIMEOUT})`,
					}),
				),
			},
			{ open: true },
		),
		executionMode: "sequential",
		execute: async (args, api, context) => {
			if (args.action === "spawn") return spawn(args, api, context, relay);
			if (args.action === "send") return send(args, api, context, relay);
			return stop(args, api, context);
		},
	});
}
