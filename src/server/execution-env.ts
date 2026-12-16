// 工具的执行环境：读、写、编辑、bash 都交给 pi-env 的守护进程执行，后端自己不替模型打开文件、不起命令。
// 整个后端一条连接，所有对话共用。守护进程在哪里启动有两种：
// - 本机模式：直接在本机启动，和后端同一个账户，不隔离。开发者的电脑上用；
// - 容器模式（tga serve --sandbox <容器名>）：用 podman exec 在一个已经在运行的容器里启动。服务器上用。
//   容器的创建、启动、资源上限和网络限制都不归后端管（deploy/sandbox/）。
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, EnvTarget } from "@earendil-works/pi-durable";
import {
	ExecutionError,
	err,
	type Result,
	type ShellExecOptions,
	type ShellExecResult,
} from "@earendil-works/pi-durable/env";
import {
	Connection,
	isConnectionLost,
	localDaemon,
	RemoteError,
	RemoteExecutionEnv,
	type RemoteExecutionEnvOptions,
	type RemoteInfo,
	type Reply,
	type RequestOptions,
} from "@earendil-works/pi-env";
import { clip } from "../shared/text.ts";
import { subagentLabel } from "./subagent/text.ts";

/** 名字里带这些词（不分大小写）的环境变量，不交给执行环境里起的进程。 */
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD/i;

/** 守护进程启动不了、连接断了时，工具的出错说明都以它开头。 */
export const UNAVAILABLE = "执行环境不可用：";

/** pi-env 在启动失败的说明后面附上启动命令的标准错误输出，中间隔着这一行（pi-env 1.5.0 的 connection.js）。 */
const STDERR_MARK = "\nremote stderr:\n";

/** 出错说明里的原因和日志里的每一行，最多留这么多个字符。 */
const MAX_LINE = 200;

/** 容器里守护进程的路径：创建容器时从 node_modules 只读挂进去的（deploy/sandbox/create.sh）。 */
const SANDBOX_DAEMON = "/opt/pi-env/pi-env";

/** 容器里放各个对话工作文件夹的目录：创建容器时挂进去的。skill 在它下面的 skills/（片段 skills 用）。 */
export const SANDBOX_WORKSPACE = "/workspace";

/** 在已有的 agent 容器内启动程序。pi-env 和 stdio MCP 都需要原样转发标准输入输出，不能分配终端。 */
export function sandboxExec(sandbox: string, ...command: string[]): [string, ...string[]] {
	return ["podman", "exec", "--interactive", sandbox, ...command];
}

/**
 * agent-browser 认的会话名变量（B-4）。执行命令时带上这个对话的会话名，同一个对话的命令用同一个浏览器，
 * 不同对话的互不干扰。由执行环境加，不靠模型每次写 --session：每条 bash 是新的 shell，模型设的变量留不到下一条。
 */
const BROWSER_SESSION = "AGENT_BROWSER_SESSION";

/** 对话的工作文件夹：<数据目录>/workspace/<对话编号>。每次按编号算出来，不存进 tga.db。 */
export function workspaceDir(dataDir: string, conversationId: ConversationId): string {
	return join(dataDir, "workspace", String(conversationId));
}

/** 复制一份环境变量，去掉名字里带 KEY、TOKEN、SECRET、PASSWORD 的。 */
function filterEnv(env: NodeJS.ProcessEnv): Record<string, string> {
	const kept: Record<string, string> = {};
	for (const [name, value] of Object.entries(env)) {
		if (value !== undefined && !SECRET_NAME.test(name)) kept[name] = value;
	}
	return kept;
}

/**
 * 从 pi-env 连接类失败的说明里取一行原因：启动命令的输出里最后一个 Error: 开头的行（Podman 这样报错）；
 * 没有时取输出的最后一行；没有输出时取 pi-env 自己那句的第一行。截到 200 个字符。导出给测试用。
 */
export function lostReason(message: string): string {
	const mark = message.indexOf(STDERR_MARK);
	const own = (mark === -1 ? message : message.slice(0, mark)).split("\n")[0] ?? "";
	const output = mark === -1 ? [] : message.slice(mark + STDERR_MARK.length).split("\n");
	const lines = output.filter((line) => line.trim() !== "");
	return clip(lines.findLast((line) => line.startsWith("Error:")) ?? lines.at(-1) ?? own, MAX_LINE);
}

/** 连接类的失败（守护进程启动不了、连接断了）换成"执行环境不可用：<原因>"，其余的错误原样返回。 */
function unavailable(error: unknown): unknown {
	if (!(error instanceof RemoteError) || !isConnectionLost(error)) return error;
	if (error.message.startsWith(UNAVAILABLE)) return error;
	return new RemoteError({ ...error.fields, message: `${UNAVAILABLE}${lostReason(error.message)}` });
}

/**
 * pi-env 的连接，只改出错说明。守护进程启动不了时，pi-env 给的是"pi-env exited with code 255 before it was ready"
 * 加几行启动命令的输出，模型和开发者都不容易看出是执行环境的问题。执行环境的每个操作都经过这三个方法，
 * 所以在这里改一处，读、写、编辑、bash 的出错说明一起变。
 */
class EnvConnection extends Connection {
	/** 连上守护进程（需要时启动它），返回它所在的系统的信息。 */
	override async info(): Promise<RemoteInfo> {
		try {
			return await super.info();
		} catch (error) {
			throw unavailable(error);
		}
	}

	/** 连上守护进程（需要时启动它），返回这次连接的编号。 */
	override async session(): Promise<number> {
		try {
			return await super.session();
		} catch (error) {
			throw unavailable(error);
		}
	}

	/** 向守护进程发一个请求。 */
	override async request(op: string, json: Record<string, unknown>, options?: RequestOptions): Promise<Reply> {
		try {
			return await super.request(op, json, options);
		} catch (error) {
			throw unavailable(error);
		}
	}
}

/**
 * 把 pi-env 交出的诊断输出（守护进程和启动命令写到标准错误的内容）逐行写进后端日志，开头加"执行环境："。
 * 平时没有输出；守护进程启动不了时是启动命令的报错。这些文字来自后端以外的进程，所以去掉控制序列和控制字符，
 * 每行截到 200 个字符。导出给测试用。
 */
export function logOutput(text: string, log: (line: string) => void): void {
	for (const raw of text.split("\n")) {
		const line = stripVTControlCharacters(raw)
			.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
			.trim();
		if (line !== "") log(`执行环境：${clip(line, MAX_LINE)}`);
	}
}

/**
 * 执行环境在哪里，系统提示片段 environment 按它写：
 * - local：本机。platform 是所在的系统（process.platform 的写法）；工具读得到后端的数据目录 dataDir，片段里要写"不要读取"；
 * - sandbox：容器。系统是 Linux，容器里看不到数据目录。
 */
export type Place =
	| { readonly kind: "local"; readonly platform: NodeJS.Platform; readonly dataDir: string }
	| { readonly kind: "sandbox" };

/** 子 agent 的执行环境另带的（B-7 的 6.5）：派它的主对话的编号，和主对话的工作文件夹（执行环境里的路径）。 */
export type MainWorkspace = { readonly conversationId: ConversationId; readonly workspace: string };

/**
 * 一个对话的执行环境：pi-env 的 RemoteExecutionEnv，当前目录（cwd）是这个对话的工作文件夹（执行环境里的路径）。
 * 另外带着它在哪里（place），片段 environment 不用访问守护进程就能取到要写的东西；这个对话的浏览器会话名（browserSession），
 * 执行命令时带上；子 agent 的还带着主对话的工作文件夹（main），片段 environment 和 bash 按它区分子 agent。
 */
export class WorkspaceEnv extends RemoteExecutionEnv {
	readonly place: Place;
	/** 这个对话的浏览器会话名 tga-<对话编号>，执行命令时作为 AGENT_BROWSER_SESSION 传进去。子 agent 也按自己的编号。 */
	readonly browserSession: string;
	/** 子 agent 的执行环境才有：派它的主对话和主对话的工作文件夹。 */
	readonly main: MainWorkspace | undefined;

	constructor(options: RemoteExecutionEnvOptions, place: Place, conversationId: ConversationId, main?: MainWorkspace) {
		super(options);
		this.place = place;
		this.browserSession = `tga-${conversationId}`;
		this.main = main;
	}

	/**
	 * 执行命令。和 pi-env 默认的做法有三处不同：
	 * - 先确保工作文件夹存在：工作目录不存在时守护进程拒绝执行。连不上守护进程时，这一步就出错。
	 * - 带上 AGENT_BROWSER_SESSION=<这个对话的会话名>；调用方自己传了同名的变量时以调用方的为准。
	 * - 本机模式下不继承守护进程的环境变量（和后端的一样），改传过滤后的副本，再加上前一条的变量；
	 *   调用方本来就不继承时不加副本。容器里的守护进程只有容器自己的环境变量，没有后端的，照常继承，
	 *   前一条的变量叠加在上面（pi-env 默认先继承守护进程的环境，再叠加调用方给的）。
	 */
	override async exec(
		command: string | readonly string[],
		options: ShellExecOptions | undefined,
		context: Context,
	): Promise<Result<ShellExecResult, ExecutionError>> {
		const made = await this.createDir(this.cwd, { recursive: true }, context);
		if (!made.ok) {
			return err(new ExecutionError(made.error.code === "aborted" ? "aborted" : "unknown", made.error.message));
		}
		const env = { [BROWSER_SESSION]: this.browserSession, ...options?.env };
		if (this.place.kind === "sandbox" || options?.inheritEnv === false) {
			return super.exec(command, { ...options, env }, context);
		}
		return super.exec(
			command,
			{ ...options, env: { ...filterEnv(process.env), ...env }, inheritEnv: false },
			context,
		);
	}
}

/** 给哪个对话建执行环境：对话编号；子对话另给派它的主对话的编号（parent）。 */
export type EnvFor = Pick<EnvTarget, "conversationId"> & { readonly parent?: ConversationId };

/** 后端的执行环境：一条 pi-env 连接，和按对话建执行环境的函数。 */
export type Execution = {
	/**
	 * 按对话建执行环境，经 subagent/child.ts 的 subagentEnv() 交给 Harness（它读文档 tga.subagent，给子对话填上 parent）。
	 * 子对话的工作文件夹是主对话的文件夹里的 a<子对话编号>/，浏览器的会话名仍按自己的编号（B-7 的 6.5）。
	 * pi-durable 每次调用工具、每次准备请求前都会调用它，它一抛错，这次调用就出错，连用不到执行环境的 web_search 和
	 * edit_tga_md 也一样。所以这里只新建一个对象，不做任何读写，也不启动守护进程；连不上守护进程，是之后某一次操作自己的出错。
	 * 每次新建没有问题（pi-durable 的 README 原文）。
	 */
	env(target: EnvFor): WorkspaceEnv;
	/** 断开连接：守护进程先结束它起的所有命令，再退出。之后的操作都出错。可以重复调用。 */
	close(): void;
};

/** 建执行环境要的东西：数据目录；容器模式下的容器名（不给就是本机模式）；写后端日志的函数。 */
export type ExecutionOptions = {
	readonly dataDir: string;
	readonly sandbox?: string;
	readonly log: (line: string) => void;
};

/**
 * 建后端的执行环境，由 startServer() 调用一次。这里不启动守护进程，也不检查容器在不在：第一次用到工具时才启动；
 * 它退出了或者连接断了，下一次操作时重新启动（pi-env 自带）。所以容器不可用时后端照常启动、照常回复，
 * 只是用到执行环境的工具出错；容器恢复以后下一次调用自动连上。出了错不退回到在本机执行。
 * 写和编辑按执行环境的 id 加路径排队（pi-durable 自带），同一种模式下所有对话的 id 都一样。
 */
export function openExecution(options: ExecutionOptions): Execution {
	const { dataDir, sandbox } = options;
	const onLog = (text: string) => logOutput(text, options.log);
	if (sandbox === undefined) {
		// 写成函数：这个系统没有对应的守护进程时，是用到工具时出错，不是后端启动不了。
		const connection = new EnvConnection({ command: async () => [localDaemon()], onLog });
		const place: Place = { kind: "local", platform: process.platform, dataDir };
		return {
			env: ({ conversationId, parent }) => {
				const main =
					parent === undefined ? undefined : { conversationId: parent, workspace: workspaceDir(dataDir, parent) };
				const cwd =
					main === undefined
						? workspaceDir(dataDir, conversationId)
						: join(main.workspace, subagentLabel(conversationId));
				return new WorkspaceEnv({ connection, id: "tga-local", cwd }, place, conversationId, main);
			},
			close: () => connection.close(),
		};
	}
	// podman exec 不把后端的环境变量带进容器；--interactive 让标准输入通到容器里，pi-env 的协议就走在标准输入输出上。
	const connection = new EnvConnection({
		command: sandboxExec(sandbox, SANDBOX_DAEMON),
		onLog,
	});
	return {
		env: ({ conversationId, parent }) => {
			const main =
				parent === undefined ? undefined : { conversationId: parent, workspace: `${SANDBOX_WORKSPACE}/${parent}` };
			const cwd =
				main === undefined
					? `${SANDBOX_WORKSPACE}/${conversationId}`
					: `${main.workspace}/${subagentLabel(conversationId)}`;
			return new WorkspaceEnv(
				{ connection, id: `tga-sandbox:${sandbox}`, cwd },
				{ kind: "sandbox" },
				conversationId,
				main,
			);
		},
		close: () => connection.close(),
	};
}
