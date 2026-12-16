// bash 的改装（阶段文档 A-4、B-7 的 6.1）：按顺序执行；前台默认 120 秒、最多 600 秒；Linux 上多一个参数 run_in_background，
// 设了（或者没设、但给的超时超过 600 秒）就建后台命令的任务（command.ts），马上返回编号、日志路径和停止命令。
import type { Context } from "@earendil-works/chord";
import {
	type ToolExecutionApi,
	type ToolExecutionResult,
	type ToolRegistration,
	type Tx,
	type Wrap,
	wrapTool,
} from "@earendil-works/pi-durable";
import { createBashTool } from "@earendil-works/pi-durable/tools";
import { bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import type { BackgroundBashDetails } from "../../protocol/details.ts";
import { durationText } from "../../shared/time-parts.ts";
import { WorkspaceEnv } from "../execution-env.ts";
import { backgroundLabel } from "../header-line.ts";
import {
	BACKGROUND_KIND,
	type BackgroundInput,
	type BackgroundTask,
	backgroundDir,
	backgroundFiles,
	commandLine,
	stopCommand,
} from "./command.ts";

/** 前台没给超时时按这么多秒执行。 */
const DEFAULT_TIMEOUT = 120;
/** 前台超时的上限（秒）：给了更大的值，按这个执行；没设 run_in_background 时，超过它的按后台跑。 */
export const MAX_TIMEOUT = 600;
/** 后台没给超时时最多跑这么多秒：30 分钟。 */
const BACKGROUND_DEFAULT_TIMEOUT = 1800;
/** 后台超时的上限（秒）：2 小时。 */
const BACKGROUND_MAX_TIMEOUT = 7200;
/** 所有对话里同时还在跑的后台命令最多几条。 */
export const BACKGROUND_LIMIT = 10;
/** 上限的出错说明里，命令最多写几个字。 */
const LIST_COMMAND_LIMIT = 60;
/** 分页扫任务记录时每页多少条。 */
const PAGE_SIZE = 100;

/** pi 的 bash 说明里讲超时的最后一句，换成 timeoutNote()。 */
const PI_TIMEOUT_NOTE = "Optionally provide a timeout in seconds.";

/** 前台超时那一句（两种系统都有）。 */
const TIMEOUT_NOTE = `Commands time out after ${DEFAULT_TIMEOUT} seconds by default and ${MAX_TIMEOUT} seconds at most; set timeout for commands that need longer.`;

/** Linux 上另加的一段：什么时候在后台跑、怎么拿结果、怎么停、别轮询、子 agent 不能用（6.1）。B-7 第 4 步定稿。 */
const BACKGROUND_NOTE = `For a command that may run longer than ${MAX_TIMEOUT / 60} minutes (training, large downloads, crawls, long builds), set run_in_background to true: the tool returns at once with an ID such as b5300, and the command keeps running in the background, for at most ${BACKGROUND_DEFAULT_TIMEOUT / 60} minutes by default (set timeout, up to ${BACKGROUND_MAX_TIMEOUT} seconds). A timeout above ${MAX_TIMEOUT} without run_in_background also runs in the background. Do not append & to the command. Its output goes to a log file, given in the result, that you can read at any time; to stop it, run the kill command given in the result.
When it ends (finished, timed out, or cut off by a backend restart), you receive a user message that starts, right after its timestamp, with a header such as "［后台命令 b5300 跑完了，退出码 0，用了 12 分 30 秒］", followed by the command and the last part of its output. The backend sends it, not the user. Do not poll or sleep to wait for it: if there is nothing else to do, end your turn. A command cut off by a restart is not rerun and may have partly run: check its log before running it again.
At most ${BACKGROUND_LIMIT} background commands run at a time, across all conversations. Subagents cannot run background commands.`;

/** 前台的参数：和 pi 的 bash 一样（包括接受多余的参数），只改了 timeout 的说明。 */
const foregroundParameters = obj(
	{
		command: str({ description: "Bash command to execute" }),
		timeout: opt(
			num({ description: `Timeout in seconds (optional, default ${DEFAULT_TIMEOUT}, maximum ${MAX_TIMEOUT})` }),
		),
	},
	{ open: true },
);

/** Linux 上的参数：多一个 run_in_background。 */
const backgroundParameters = obj(
	{
		command: str({ description: "Bash command to execute" }),
		timeout: opt(
			num({
				description: `Timeout in seconds (optional; default ${DEFAULT_TIMEOUT}, maximum ${MAX_TIMEOUT}; in the background default ${BACKGROUND_DEFAULT_TIMEOUT}, maximum ${BACKGROUND_MAX_TIMEOUT})`,
			}),
		),
		run_in_background: opt(
			bool({
				description:
					"Run the command in the background (optional, default false): returns at once, and a message arrives when it ends",
			}),
		),
	},
	{ open: true },
);

/** 一次调用怎么跑：前台给 pi 的 bash 的超时，后台的时限（都是秒）。 */
export type BashPlan =
	| { readonly kind: "foreground"; readonly timeout: number | undefined }
	| { readonly kind: "background"; readonly timeoutSeconds: number };

/**
 * 参数对应前台还是后台、时限多少（6.1）。background 是这个系统支持后台命令（Linux）。
 * - 不支持时：照旧前台，没给超时按 120 秒，超过 600 秒按 600 秒，其他值原样交给 pi 检查；
 * - run_in_background 是 true，或者没设、但给的超时超过 600 秒：后台，没给超时按 1800 秒，超过 7200 秒按 7200 秒；
 *   超时不是正数时出错（后台命令要在建任务前查好，pi 的 bash 查不到它）；
 * - 其余照旧前台。
 */
export function bashPlan(args: { timeout?: number; run_in_background?: boolean }, background: boolean): BashPlan {
	const { timeout } = args;
	const foreground: BashPlan = {
		kind: "foreground",
		timeout: timeout === undefined ? DEFAULT_TIMEOUT : Math.min(timeout, MAX_TIMEOUT),
	};
	if (!background) return foreground;
	const wanted =
		args.run_in_background === true ||
		(args.run_in_background === undefined && timeout !== undefined && timeout > MAX_TIMEOUT);
	if (!wanted) return foreground;
	if (timeout !== undefined && !(Number.isFinite(timeout) && timeout > 0)) {
		throw new Error("timeout 要是正数（秒）");
	}
	return {
		kind: "background",
		timeoutSeconds: timeout === undefined ? BACKGROUND_DEFAULT_TIMEOUT : Math.min(timeout, BACKGROUND_MAX_TIMEOUT),
	};
}

/** 一条还在跑的后台命令，上限的出错说明和 /tasks 要用的字段（在提交里从任务记录复制出来）。 */
export type Running = {
	readonly id: number;
	readonly conversationId: number;
	readonly command: string;
	readonly createdAt: number;
	/** 最多跑多久（秒）。 */
	readonly timeoutSeconds: number;
};

/**
 * 在提交里扫出所有对话里还在跑的后台命令：种类是 tga.bg-command、状态是 running（正在跑或者正在送回）或 pending
 * （后端刚重启、还没接着做）。结束了的任务记录一直留着，按状态查就不用每次把它们都翻一遍。
 * 上限检查用它，/tasks（server/tasks.ts）也用它。
 */
export async function runningCommands(tx: Tx): Promise<Running[]> {
	const found: Running[] = [];
	for (const status of ["running", "pending"] as const) {
		let cursor: Parameters<Tx["scanTasks"]>[2];
		do {
			const page = await tx.scanTasks({ kind: BACKGROUND_KIND, status }, PAGE_SIZE, cursor);
			for (const record of page.items) {
				const input = record.input as unknown as BackgroundInput;
				found.push({
					id: record.id,
					conversationId: record.conversationId,
					command: input.command,
					createdAt: input.createdAt,
					timeoutSeconds: input.timeoutSeconds,
				});
			}
			cursor = page.next;
		} while (cursor !== undefined);
	}
	return found.sort((a, b) => a.id - b.id);
}

/** 满 10 条时的出错说明：列出正在跑的每一条的编号、哪个对话、命令的开头、跑了多久和停止命令。 */
function limitText(running: readonly Running[], current: number, now: number, dir: string): string {
	const lines = running.map((item) => {
		const scope = item.conversationId === current ? "本对话" : `对话 ${item.conversationId}`;
		const command = commandLine(item.command);
		const head =
			[...command].length > LIST_COMMAND_LIMIT ? `${[...command].slice(0, LIST_COMMAND_LIMIT).join("")}…` : command;
		const stop = stopCommand(backgroundFiles(dir, item.id));
		return `- ${backgroundLabel(item.id)}（${scope}，跑了 ${durationText(now - item.createdAt)}）${head}；停止：${stop}`;
	});
	return [
		`后台命令最多同时跑 ${BACKGROUND_LIMIT} 条，现在已经有 ${running.length} 条：`,
		...lines,
		"等其中一条跑完，或者停掉不用的，再起新的。",
	].join("\n");
}

/** 一段给模型的文字。 */
function text(value: string) {
	return [{ type: "text" as const, text: value }];
}

/**
 * 按后台跑：在一次提交里先数还在跑的后台命令（满 10 条出错，不排队），再建一个属于这个对话、标成后台的任务
 * （对话的 Esc、空闲等待碰不到它；在工具里建、属于对话，重启后照样接着做）。马上返回编号、时限、日志路径和停止命令。
 * pi 的 bash 声明了结构化输出（给 executeTool() 的调用方和代码模式用，格式是 output、truncated、exitCode），改装后的结果也要给，
 * 不然 pi-durable 每次都报 extension_error：output 是给模型的这段文字，退出码写 0（后台命令起来了），另带编号和日志路径。
 */
async function startBackground(
	command: string,
	timeoutSeconds: number,
	api: ToolExecutionApi,
	context: Context,
	task: BackgroundTask,
): Promise<ToolExecutionResult> {
	const env = api.env;
	if (!(env instanceof WorkspaceEnv)) throw new Error("没有执行环境，起不了后台命令");
	const dir = backgroundDir(env.place);
	const input: BackgroundInput = { conversationId: api.conversationId, command, timeoutSeconds, createdAt: api.now() };
	const taskId = await api.commit(async (tx) => {
		const running = await runningCommands(tx);
		if (running.length >= BACKGROUND_LIMIT) throw new Error(limitText(running, api.conversationId, api.now(), dir));
		if (context.abortSignal?.aborted) throw new Error("已中止");
		return tx.createTask(task, input, { ownership: { kind: "conversation" }, background: true });
	}, context);
	const id = backgroundLabel(taskId);
	const files = backgroundFiles(dir, taskId);
	const output = [
		`后台命令 ${id} 开始跑了，最多跑 ${durationText(timeoutSeconds * 1000)}；跑完后会收到一条以［后台命令 ${id} …］开头的消息。`,
		`输出写在 ${files.log}，随时可以读。`,
		`要停掉它：${stopCommand(files)}`,
	].join("\n");
	return {
		output: text(output),
		structuredOutput: { output, truncated: false, exitCode: 0, background: true, id, log: files.log },
		details: { background: true, id, log: files.log, timeoutSeconds } satisfies BackgroundBashDetails,
	};
}

/** pi 的 bash 超时时抛出的错误：Command timed out after N seconds。 */
function isTimeout(error: unknown): error is Error {
	return error instanceof Error && error.message.startsWith("Command timed out after");
}

/** 子 agent 设了 run_in_background 时的出错说明（6.1）。 */
export const SUBAGENT_NO_BACKGROUND = `子 agent 不能起后台命令，命令最多跑 ${MAX_TIMEOUT / 60} 分钟`;

/** 这次调用是不是在子对话里：子对话的执行环境带着主对话的工作文件夹（subagent/child.ts 的工厂按文档 tga.subagent 建）。 */
function inSubagent(api: ToolExecutionApi): boolean {
	return api.env instanceof WorkspaceEnv && api.env.main !== undefined;
}

/** 建 bash 的改装要的东西：这个系统支持后台命令（Linux）；后台命令的任务定义。 */
export type BashWrapOptions = {
	readonly background: boolean;
	readonly task: BackgroundTask;
};

/**
 * bash 的改装，装在 TGA 扩展的 wraps 里。wrapTool 只按名字找要改装的工具，第一个参数新建的工具只用来提供名字（pi 的示例 29
 * 也这样写），改装的是对话实际用的那个：
 * - 按顺序执行，"写脚本、再运行它"这类放在同一次回答里的调用不会先后颠倒；
 * - 参数和说明：不支持后台命令时只改超时那一句；支持时多一个 run_in_background，说明多一段（BACKGROUND_NOTE）；
 * - 执行：按 bashPlan() 走前台或后台。前台超时的出错说明里，支持后台命令时多一句"要跑更久的，设 run_in_background 重新跑"；
 * - 子对话里没有后台（6.1）：设了 run_in_background 时出错，给的超时超过 600 秒按 600 秒在前台跑。参数和说明是所有对话共用的，
 *   子 agent 的说明里另外写明。
 */
export function bashWrap(options: BashWrapOptions): Wrap<ToolRegistration> {
	// 改装后的参数和 pi 的不一样（多一个 run_in_background），所以按不带参数类型的 ToolRegistration 改装。
	const base: ToolRegistration = createBashTool();
	return wrapTool(base, (bash) => ({
		...bash,
		executionMode: "sequential",
		description: bash.description.replace(
			PI_TIMEOUT_NOTE,
			options.background ? `${TIMEOUT_NOTE}\n${BACKGROUND_NOTE}` : TIMEOUT_NOTE,
		),
		parameters: options.background ? backgroundParameters : foregroundParameters,
		execute: async (raw, api, context) => {
			const args = raw as BashArgs;
			const subagent = inSubagent(api);
			if (subagent && options.background && args.run_in_background === true) throw new Error(SUBAGENT_NO_BACKGROUND);
			const background = options.background && !subagent;
			const plan = bashPlan(args, background);
			if (plan.kind === "background") {
				return startBackground(args.command, plan.timeoutSeconds, api, context, options.task);
			}
			const { run_in_background: _ignored, ...rest } = args;
			try {
				return await bash.execute({ ...rest, timeout: plan.timeout }, api, context);
			} catch (error) {
				if (background && isTimeout(error)) {
					throw new Error(`${error.message}（要跑更久的，设 run_in_background 重新跑）`);
				}
				throw error;
			}
		},
	}));
}

/** 改装后的 bash 收到的参数（参数表是开放的，可能还有别的，照原样交给 pi 的 bash）。 */
type BashArgs = { command: string; timeout?: number; run_in_background?: boolean; [key: string]: unknown };
