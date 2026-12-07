// 工具的执行环境：每个对话的工作文件夹，以及执行命令时过滤环境变量。
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, EnvTarget } from "@earendil-works/pi-durable";
import type { ExecutionError, Result, ShellExecOptions, ShellExecResult } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";

/** 名字里带这些词（不分大小写）的环境变量，不交给执行环境里起的进程。 */
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD/i;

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
 * 只改了执行命令的 NodeExecutionEnv。NodeExecutionEnv 的 shellEnv 只能在后端的环境变量之上追加和覆盖，
 * 删不掉，所以在 exec 里换掉整份环境变量。文件读写照旧。
 */
export class FilteredEnv extends NodeExecutionEnv {
	/** 执行命令：不继承后端的全部环境变量，改传过滤后的副本，再加上调用方自己传的变量。调用方本来就不继承时原样交给父类。 */
	exec(
		command: string | readonly string[],
		options: ShellExecOptions | undefined,
		context: Context,
	): Promise<Result<ShellExecResult, ExecutionError>> {
		if (options?.inheritEnv === false) return super.exec(command, options, context);
		const env = { ...filterEnv(process.env), ...options?.env };
		return super.exec(command, { ...options, env, inheritEnv: false }, context);
	}
}

/**
 * 交给 Harness 的 env 函数。pi-durable 每次工具调用、每次准备请求时都会调用它：先确保对话的工作文件夹存在，
 * 再建一个以它为当前目录的执行环境。每次新建执行环境没有问题（pi-durable 的 README 原文）：写和编辑按执行环境的 id
 * 和文件路径排队，所有本机执行环境的 id 都一样。
 */
export function workspaceEnv(dataDir: string): (target: EnvTarget) => Promise<FilteredEnv> {
	return async ({ conversationId }) => {
		const cwd = workspaceDir(dataDir, conversationId);
		await mkdir(cwd, { recursive: true });
		return new FilteredEnv({ cwd });
	};
}
