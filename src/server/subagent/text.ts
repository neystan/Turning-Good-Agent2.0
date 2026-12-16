// 子 agent（阶段文档 B-7 的 6.5、6.7）不碰后端的部分：编号、一段话的开头、送回主对话的三种消息、子 agent 的说明。
import { clip } from "../../shared/text.ts";
import { durationText } from "../../shared/time-parts.ts";
import { HEADER_END, SUBAGENT_HEADER, SUBAGENT_NOTICE } from "../header-line.ts";
import type { RelayInput, RelayResult } from "../relay.ts";

/** 开头那行里，它在回答的那条消息最多写几个字。 */
export const PREVIEW_LIMIT = 30;
/** 送回的回答、最后说的话最多几个字（按码点数），超过的截掉。 */
export const ANSWER_LIMIT = 20_000;
/** 出错原因最多写几个字。 */
const REASON_LIMIT = 300;

/** 子 agent 的编号：a 加子对话的编号，比如 a5400。也是它的工作文件夹在主对话的文件夹里的名字。 */
export function subagentLabel(conversationId: number): string {
	return `a${conversationId}`;
}

/** 放进一行里的文字：空白（包括换行）合成一个空格，"］"换成半角（免得开头那行提前结束），超过 max 个字截断，加"…"。 */
function oneLine(text: string, max: number): string {
	return clip(text.replace(/\s+/gu, " ").replaceAll(HEADER_END, "]").trim(), max);
}

/** 一段话的开头：合成一行，最多 30 个字。开头那行、上限的出错说明里用。 */
export function previewOf(text: string): string {
	return oneLine(text, PREVIEW_LIMIT);
}

/** 正文最多 2 万字，超过的截掉，末尾写还有多少字、完整的在哪个子对话里。 */
function bounded(text: string, label: string): string {
	const chars = [...text];
	if (chars.length <= ANSWER_LIMIT) return text;
	const rest = chars.length - ANSWER_LIMIT;
	return `${chars.slice(0, ANSWER_LIMIT).join("")}\n……（后面还有 ${rest} 字，完整的在子对话 ${label} 里）`;
}

/**
 * 子 agent 送回主对话的消息（6.7），交给送信任务作写法。第一行是开头，方括号是全角的：
 * - 回答了：［子 agent a5400 回答了：<它在回答的那条消息的前 30 个字>］，下面是这一轮最后的回答，最多 2 万字；
 * - 超时被停了：［子 agent a5400 超时被停了：做满了 30 分，没做完］，下面是"最后说到："和被停下前最后说的话，没有时不写；
 * - 出错了：［子 agent a5400 出错了：<原因>］。
 * 有子 agent 写的文字（回答、最后说的话）时，开头那行下面先加一行提示 SUBAGENT_NOTICE，再接文字。
 * 正文只有回答的文字，不带思考和中间的工具调用：这些在子对话里，开发者切过去看得到。
 */
export function subagentReport(input: RelayInput, result: RelayResult): string {
	const label = subagentLabel(input.target);
	const head = (text: string) => `${SUBAGENT_HEADER}${input.target} ${text}${HEADER_END}`;
	switch (result.kind) {
		case "answer": {
			const line = head(`回答了：${previewOf(input.message)}`);
			return result.text === ""
				? `${line}\n（回答里没有文字）`
				: `${line}\n${SUBAGENT_NOTICE}\n${bounded(result.text, label)}`;
		}
		case "timeout": {
			const line = head(`超时被停了：做满了 ${durationText(input.deadline - input.createdAt)}，没做完`);
			return result.last === "" ? line : `${line}\n${SUBAGENT_NOTICE}\n最后说到：${bounded(result.last, label)}`;
		}
		case "error":
			return head(`出错了：${oneLine(result.reason, REASON_LIMIT)}`);
	}
}

/**
 * 子 agent 的说明（6.5）：派它时写进子对话的 instructions，pi-durable 放在系统提示的最后。label 是它的编号，
 * minutes 是 bash 前台命令最多跑几分钟（background/bash.ts 的 MAX_TIMEOUT）。B-7 第 4 步定稿；B-9 加上不写 skill
 * （规格 3.18）：只是提示词，它有写文件和 bash，挡不住。
 */
export function subagentInstructions(label: string, minutes: number): string {
	return `你是主 agent 派出来做事的子 agent（${label}）。你的回答会送回给主 agent，不是直接给用户看；用户偶尔也会直接在这里跟你说话，那时就回答用户。只做交给你的事，做完把结论写清楚：要点、出处、还没弄清的地方。主 agent 只看得到你这一轮最后的回答，看不到中间的工具调用和输出，所以最后的回答要能单独看懂。长的内容（整理好的资料、报告、表格）写进你的工作文件夹里的文件，回答里给要点和文件路径；主 agent 的工作文件夹是上一级，任务里提到的主 agent 的文件在那里。你不能记笔记、改 TGA.md、建定时任务、派子 agent 或起后台命令，也不要新建、修改或删除 skill；bash 的命令最多跑 ${minutes} 分钟。`;
}
