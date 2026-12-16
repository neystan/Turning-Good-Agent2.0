// 后台命令的任务 tga.bg-command（阶段文档 B-7 的 6.2、6.3）：bash 按后台跑时建它。它经执行环境执行一段包装脚本：记下进程号，
// 命令的输出写进日志文件，退出码写进文件；跑完、超时被结束或者被后端重启打断以后，往发起它的对话送一条用户消息。
// 重启以后不重跑命令：起命令之前先提交"下一步是检查"，重启后只看退出码文件（pi-durable spec 5.2"Effect sandwich"）。
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { Context } from "@earendil-works/chord";
import { type ConversationId, defineTask, type RunningTask, type TaskRuntime } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { clip } from "../../shared/text.ts";
import { dateTimeText, durationText } from "../../shared/time-parts.ts";
import { type Place, WorkspaceEnv } from "../execution-env.ts";
import { BACKGROUND_HEADER, HEADER_END } from "../header-line.ts";

/** 任务种类，存在任务记录的 kind 里；上限按它找。 */
export const BACKGROUND_KIND = "tga.bg-command";

/** 容器里放后台命令文件的目录。 */
const SANDBOX_DIR = "/tmp/tga-bg";
/** 送回的消息里，输出的最后一段最多几个字（按码点数）。 */
export const TAIL_LIMIT = 2000;
/** 读日志末尾时最多读多少字节：一个字最多 4 个字节，多读 4 个字节好跳过被截开的那个字。 */
const TAIL_BYTES = TAIL_LIMIT * 4 + 4;
/** 送回的消息、出错说明里，命令最多写几个字。 */
const COMMAND_LIMIT = 200;
/** 起新命令时删掉多少分钟以前的文件：7 天。 */
const KEEP_MINUTES = 7 * 24 * 60;
/** 出错原因最多写几个字。 */
const REASON_LIMIT = 200;

/**
 * 任务的输入，建好以后不变：送回消息的对话（就是发起它的对话）、命令原文、时限（秒）、建的时间（Harness 时钟的毫秒数）。
 */
export type BackgroundInput = {
	readonly conversationId: ConversationId;
	readonly command: string;
	readonly timeoutSeconds: number;
	readonly createdAt: number;
};

/**
 * 命令的结局：跑完了（退出码；跑完的时刻，重启前就跑完的不知道是什么时候，没有这一项）、超时被结束了、
 * 被后端重启打断了、没能跑起来（写不了命令文件、执行环境不可用等，带原因）。
 */
export type BackgroundOutcome =
	| { readonly kind: "finished"; readonly exitCode: number; readonly endedAt?: number }
	| { readonly kind: "timeout" }
	| { readonly kind: "interrupted" }
	| { readonly kind: "failed"; readonly reason: string };

/** 任务的 checkpoint：start 是刚建好；check 是已经要起命令了（重启后从这里接着做就只检查）；report 是结局定了、该送回了。 */
export type BackgroundCheckpoint =
	| { readonly phase: "start" }
	| { readonly phase: "check" }
	| { readonly phase: "report"; readonly outcome: BackgroundOutcome };

type BackgroundRuntime = TaskRuntime<BackgroundInput, BackgroundCheckpoint, null, object>;
type BackgroundTaskRecord<P extends BackgroundCheckpoint["phase"]> = RunningTask<
	BackgroundInput,
	Extract<BackgroundCheckpoint, { phase: P }>,
	null
>;

/** 后台命令的编号：b 加任务编号（pi-durable 分配，全局唯一），比如 b5300。 */
export function backgroundLabel(taskId: number): string {
	return `b${taskId}`;
}

/**
 * 后台命令的文件放在哪（执行环境里的路径）：容器里是 /tmp/tga-bg；本机模式（Linux）是系统临时文件夹里的
 * tga-bg-<数据目录路径的哈希前 8 位>，同一台电脑上的几个后端（比如并行的测试）各用各的，任务编号相同也不会互相覆盖。
 */
export function backgroundDir(place: Place): string {
	if (place.kind === "sandbox") return SANDBOX_DIR;
	const hash = createHash("sha256").update(resolve(place.dataDir)).digest("hex").slice(0, 8);
	return join(tmpdir(), `tga-bg-${hash}`);
}

/** 一条后台命令的四个文件：命令原文 .sh、输出 .log、进程号 .pid、退出码 .exit。 */
export type BackgroundFiles = {
	readonly script: string;
	readonly log: string;
	readonly pid: string;
	readonly exit: string;
};

/** 按目录和任务编号算出四个文件的路径。目录用正斜杠拼：后台命令只在 Linux 上跑。 */
export function backgroundFiles(dir: string, taskId: number): BackgroundFiles {
	const base = `${dir}/${backgroundLabel(taskId)}`;
	return { script: `${base}.sh`, log: `${base}.log`, pid: `${base}.pid`, exit: `${base}.exit` };
}

/** 只有这些字符的文字写进 shell 命令时不用加引号（Python 标准库 shlex.quote 认的安全字符）。 */
const SHELL_SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;

/**
 * 把一段文字写成 shell 里的一个词，照 Python 标准库 shlex.quote 的规则：只有安全字符时原样写，否则用单引号包起来，
 * 里面的单引号写成 '"'"'。本机模式下文件放在系统临时文件夹里，它的路径可能带空格或 shell 的特殊字符，直接拼进命令会被拆开。
 * 容器里的 /tmp/tga-bg 只有安全字符，写出来和不加引号时一样。
 */
export function shellQuote(text: string): string {
	if (SHELL_SAFE.test(text)) return text;
	return `'${text.replaceAll("'", `'"'"'`)}'`;
}

/** 停止命令：结束包装脚本所在的整个进程组（pi-env 给每条命令开一个新会话，包装脚本就是组长，第 1 步核实）。 */
export function stopCommand(files: BackgroundFiles): string {
	return `kill -- -$(cat ${shellQuote(files.pid)})`;
}

/**
 * 包装脚本（6.2）：删掉目录里 7 天前的文件；把自己的进程号写进 .pid；用 bash 执行 .sh，输出都写进 .log；
 * 把退出码写进 .exit，以同样的退出码退出。时限交给执行命令时的超时。被停止命令或超时结束时整组被结束，不写 .exit。
 * 用 -mmin 不用 -mtime：-mtime 按整天截断，+7 要满 8 天才删。路径都经 shellQuote()。
 */
export function wrapperScript(dir: string, files: BackgroundFiles): string {
	const q = shellQuote;
	return [
		`find ${q(dir)} -maxdepth 1 -type f -mmin +${KEEP_MINUTES} -delete 2>/dev/null`,
		`echo $$ > ${q(files.pid)}`,
		`bash ${q(files.script)} > ${q(files.log)} 2>&1`,
		"code=$?",
		`echo $code > ${q(files.exit)}`,
		"exit $code",
	].join("\n");
}

/** 命令的写法：空白（包括换行）合成一个空格，超过 200 个字只写前 200 个，加"…"。 */
export function commandLine(command: string): string {
	return clip(command.trim().replace(/\s+/gu, " "), COMMAND_LIMIT);
}

/**
 * 输出的最后一段：去掉终端控制序列和控制字符（换行、制表符留着，回车当换行），取最后 2000 个字（按码点数），
 * 去掉首尾空白；没有时写"（没有输出）"。输出来自命令，可能带着清屏、改颜色的序列，原样放进消息会弄乱 CLI。
 */
export function outputTail(text: string): string {
	const clean = stripVTControlCharacters(text)
		.replace(/\r\n?/gu, "\n")
		.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu, "");
	const chars = [...clean];
	const tail = chars
		.slice(Math.max(0, chars.length - TAIL_LIMIT))
		.join("")
		.trim();
	return tail === "" ? "（没有输出）" : tail;
}

/**
 * 送回对话的消息（6.3）。第一行是开头，方括号是全角的：
 * - 跑完了（退出码不是 0 也是这样）：［后台命令 b5300 跑完了，退出码 0，用了 12 分 30 秒］；重启前就跑完的不知道用了多久，不写；
 * - 超时被结束了：［后台命令 b5300 超时被结束了：跑满了 30 分，可能已经跑了一部分］；
 * - 被后端重启打断了：［后台命令 b5300 没跑完：后端重启时被结束了，可能已经跑了一部分］，命令后面写起于几点；
 * - 没能跑起来：［后台命令 b5300 没能跑起来：<原因>］，没有输出可看。
 * 第二行是命令，再往下是日志的路径和输出的最后一段（tail 已经按 outputTail() 整理好）。
 */
export function reportText(
	taskId: number,
	input: Pick<BackgroundInput, "command" | "timeoutSeconds" | "createdAt">,
	outcome: BackgroundOutcome,
	log: string,
	tail: string,
	timeZone: string,
): string {
	const head = (text: string) => `${BACKGROUND_HEADER}${taskId} ${text}${HEADER_END}`;
	const command = `命令：${commandLine(input.command)}`;
	switch (outcome.kind) {
		case "finished": {
			const took = outcome.endedAt === undefined ? "" : `，用了 ${durationText(outcome.endedAt - input.createdAt)}`;
			return [
				head(`跑完了，退出码 ${outcome.exitCode}${took}`),
				command,
				`完整输出在 ${log}，最后一段：`,
				tail,
			].join("\n");
		}
		case "timeout":
			return [
				head(`超时被结束了：跑满了 ${durationText(input.timeoutSeconds * 1000)}，可能已经跑了一部分`),
				command,
				`已有的输出在 ${log}，最后一段：`,
				tail,
			].join("\n");
		case "interrupted":
			return [
				head("没跑完：后端重启时被结束了，可能已经跑了一部分"),
				`${command}（起于 ${dateTimeText(input.createdAt, timeZone)}）`,
				`已有的输出在 ${log}，最后一段：`,
				tail,
			].join("\n");
		case "failed":
			return [head(`没能跑起来：${oneLine(outcome.reason)}`), command].join("\n");
	}
}

/** 出错原因合成一行、截到 200 个字，放进开头那行。 */
function oneLine(reason: string): string {
	return clip(reason.replace(/\s+/gu, " ").replaceAll(HEADER_END, "]").trim(), REASON_LIMIT);
}

/** 任务所在对话的执行环境；TGA 的执行环境都是 WorkspaceEnv，拿不到时（正常不会发生）为 undefined。 */
async function workspaceEnv(runtime: BackgroundRuntime, context: Context): Promise<WorkspaceEnv | undefined> {
	const env = await runtime.env(context);
	return env instanceof WorkspaceEnv ? env : undefined;
}

/**
 * 读日志的末尾：按位置只读最后 TAIL_BYTES 个字节，不把整个文件读进来；从中间开始读时跳过被截开的那个字的后半截。
 * 读不了（文件不在、执行环境不可用）时为空。
 */
async function readTail(env: ExecutionEnv, path: string, context: Context): Promise<string> {
	const opened = await env.openBinaryReader(path, undefined, context);
	if (!opened.ok) return "";
	const reader = opened.value;
	try {
		const info = await reader.info(context);
		if (!info.ok) return "";
		const { size } = info.value;
		const length = Math.min(size, TAIL_BYTES);
		const read = await reader.read(size - length, length, context);
		if (!read.ok) return "";
		const bytes = read.value;
		let start = 0;
		// UTF-8 的后续字节是 10xxxxxx；从文件中间开始读时，开头可能落在一个字的中间。
		if (length < size) while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++;
		return new TextDecoder().decode(bytes.subarray(start));
	} finally {
		await reader.close(context);
	}
}

/**
 * 起命令（start 那一步的后半段）：写 .sh，经执行环境执行包装脚本，时限是任务的 timeoutSeconds。执行环境拿不到、写不了文件、
 * 执行环境不可用时是"没能跑起来"；超时是"超时被结束了"；被中止（不是 close 引起的）算"被打断了"。
 */
async function run(
	task: BackgroundTaskRecord<"start">,
	runtime: BackgroundRuntime,
	context: Context,
): Promise<BackgroundOutcome> {
	const env = await workspaceEnv(runtime, context);
	if (env === undefined) return { kind: "failed", reason: "没有执行环境" };
	const dir = backgroundDir(env.place);
	const files = backgroundFiles(dir, runtime.taskId);
	const wrote = await env.writeFile(files.script, `${task.input.command}\n`, context);
	if (!wrote.ok) return { kind: "failed", reason: wrote.error.message };
	const result = await env.exec(wrapperScript(dir, files), { timeout: task.input.timeoutSeconds }, context);
	if (result.ok) return { kind: "finished", exitCode: result.value.exitCode, endedAt: runtime.now() };
	if (result.error.code === "timeout") return { kind: "timeout" };
	if (result.error.code === "aborted") return { kind: "interrupted" };
	return { kind: "failed", reason: result.error.message };
}

/**
 * 删掉同名的旧 .exit（全仓审阅第 4 项）：文件名只由目录和任务编号决定，tga.db 换回更早的备份以后编号会重用，
 * 临时目录里上一条同号命令的 .exit 可能还在；新命令要是被后端重启打断，check 会把旧的退出码当成它的。
 * 删不掉时返回"没能跑起来"的结局，不起命令；执行环境拿不到时返回 undefined，交给 run() 去报。
 */
async function clearStaleExit(runtime: BackgroundRuntime, context: Context): Promise<BackgroundOutcome | undefined> {
	const env = await workspaceEnv(runtime, context);
	if (env === undefined) return undefined;
	const { exit } = backgroundFiles(backgroundDir(env.place), runtime.taskId);
	const removed = await env.remove(exit, { force: true }, context);
	return removed.ok ? undefined : { kind: "failed", reason: removed.error.message };
}

/**
 * start：先删掉同名的旧 .exit，再提交"下一步是 check"，然后起命令（run()），命令结束后提交结局，下一步 report。
 * 先删后提交：提交以后看到的 .exit 只能是这一次写的，刚提交就被打断也一样。后端关闭（close）时执行命令被中止、
 * 之后的提交也会被拒：这时直接抛出，不提交结局，重开以后从 check 接着做。
 */
async function start(task: BackgroundTaskRecord<"start">, runtime: BackgroundRuntime, context: Context) {
	const stale = await clearStaleExit(runtime, context);
	await runtime.commit(() => ({ status: "running", checkpoint: { phase: "check" } }), context);
	const outcome = stale ?? (await run(task, runtime, context));
	if (context.abortSignal?.aborted) throw new Error("已中止");
	await runtime.commit(() => ({ status: "running", checkpoint: { phase: "report", outcome } }), context);
}

/**
 * check：只有后端重启以后才走到这一步，只读文件、不起命令。.exit 在而且是个整数，就是重启前已经跑完了；
 * 不在（命令被重启结束了，包装脚本没来得及写），就是被打断了。
 */
async function check(_task: BackgroundTaskRecord<"check">, runtime: BackgroundRuntime, context: Context) {
	const env = await workspaceEnv(runtime, context);
	let outcome: BackgroundOutcome = { kind: "interrupted" };
	if (env !== undefined) {
		const exit = await env.readTextFile(backgroundFiles(backgroundDir(env.place), runtime.taskId).exit, context);
		const code = exit.ok ? Number(exit.value.trim()) : Number.NaN;
		if (exit.ok && exit.value.trim() !== "" && Number.isInteger(code)) outcome = { kind: "finished", exitCode: code };
	}
	if (context.abortSignal?.aborted) throw new Error("已中止");
	await runtime.commit(() => ({ status: "running", checkpoint: { phase: "report", outcome } }), context);
}

/**
 * report：删掉 .pid（免得以后进程号被别的进程用了，停止命令误伤），读日志的最后一段，在一次提交里往对话送消息并结束。
 * whenBusy 是 steer：对话正忙时在当前这一步做完以后并进去，空着时开始新的一轮；requestId 防止重复送。
 * 要送到的对话不在了（正常不会发生）时以 failed 结束，后台报告里记一行。
 */
async function report(
	task: BackgroundTaskRecord<"report">,
	runtime: BackgroundRuntime,
	context: Context,
	timeZone: string,
) {
	const { input } = task;
	const { outcome } = task.state.checkpoint;
	const env = await workspaceEnv(runtime, context);
	const files = env === undefined ? undefined : backgroundFiles(backgroundDir(env.place), runtime.taskId);
	let tail = "";
	if (env !== undefined && files !== undefined) {
		await env.remove(files.pid, { force: true }, context);
		if (outcome.kind !== "failed") tail = await readTail(env, files.log, context);
	}
	const handle = await runtime.conversation(input.conversationId, context);
	if (handle === undefined) {
		const message = `后台命令 ${backgroundLabel(runtime.taskId)} 要送到的对话 ${input.conversationId} 不存在`;
		runtime.report(new Error(message));
		await runtime.commit(() => ({ status: "terminal", outcome: { status: "failed", error: { message } } }), context);
		return;
	}
	const log = files?.log ?? "（执行环境不可用，不知道日志在哪）";
	const content = reportText(runtime.taskId, input, outcome, log, outputTail(tail), timeZone);
	await runtime.commit(async (tx) => {
		// pi-durable 要求送消息排在这次提交的第一次表写入之前；任务的结束由返回值和它一起写入。
		await handle.submit(tx, {
			type: "input",
			content,
			whenBusy: "steer",
			requestId: `bg-command:${runtime.taskId}`,
		});
		return { status: "terminal", outcome: { status: "completed", result: null } };
	}, context);
}

/**
 * 后台命令的任务定义，装在 TGA 扩展的 tasks 里。timeZone 是后端的系统时区（启动时读一次），"起于几点"按它写。
 * 被中止（Harness.abortTask()，或者带 background 的对话中止；TGA 自己不这样做）时直接以 aborted 结束，命令随执行被中止。
 */
export function backgroundTask(timeZone: string) {
	return defineTask<BackgroundInput, BackgroundCheckpoint, null>({
		name: BACKGROUND_KIND,
		version: 1,
		initial: () => ({ phase: "start" }),
		phases: {
			start: (task, runtime, context) => start(task, runtime, context),
			check: (task, runtime, context) => check(task, runtime, context),
			report: (task, runtime, context) => report(task, runtime, context, timeZone),
		},
		abort: (_task, runtime, context) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
	});
}

/** 后台命令的任务定义的类型，建任务时要用。 */
export type BackgroundTask = ReturnType<typeof backgroundTask>;
