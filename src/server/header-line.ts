// 后端送进对话的用户消息的开头那行（定时任务 B-6，后台命令、子 agent B-7）：一行全角方括号括起来的说明，人和模型靠它认出
// 这条消息不是开发者自己说的（DECISIONS 2026-12-11：不另做标记）。各自怎么写在各自的模块里，这里放共用的前缀、结尾和去掉这一行的函数。

/** 定时任务的开头那行以它开头，后面紧跟任务编号：［定时任务 s5200，…］。 */
export const SCHEDULE_HEADER = "［定时任务 s";
/** 后台命令的开头那行以它开头，后面紧跟任务编号：［后台命令 b5300 …］。 */
export const BACKGROUND_HEADER = "［后台命令 b";
/** 子 agent 送回的消息的开头那行以它开头，后面紧跟子对话的编号：［子 agent a5400 …］。 */
export const SUBAGENT_HEADER = "［子 agent a";
/** 开头那行的结尾。 */
export const HEADER_END = "］";

/** 认得出的开头。 */
const HEADERS: readonly string[] = [SCHEDULE_HEADER, BACKGROUND_HEADER, SUBAGENT_HEADER];

/**
 * 去掉后端送来的消息开头那行：第一行以认得出的开头开始、以"］"结尾时去掉它，返回下面的内容；别的文字原样返回。
 * 自动附上找笔记前用它（B-6 的 6.6、B-7 的 6.3），免得开头那行里的"定时""任务""后台""命令"等字把不相干的笔记带出来。
 * 开发者自己打出同样的开头也会被去掉，和不区分送来的消息一致。
 */
export function withoutHeaderLine(text: string): string {
	const newline = text.indexOf("\n");
	const first = newline === -1 ? text : text.slice(0, newline);
	if (!first.endsWith(HEADER_END) || !HEADERS.some((header) => first.startsWith(header))) return text;
	return newline === -1 ? "" : text.slice(newline + 1);
}
