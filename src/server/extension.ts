// TGA 自己的扩展 tga：改装 pi 自带的写、编辑和 bash。
import { defineExtension, type ToolRegistration, wrapTool } from "@earendil-works/pi-durable";
import { createBashTool, createEditTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { num, obj, opt, str } from "@earendil-works/pi-schema";

/** bash 没给超时时按这么多秒执行。 */
const DEFAULT_BASH_TIMEOUT = 120;
/** bash 超时的上限（秒）：给了更大的值，按这个执行。 */
const MAX_BASH_TIMEOUT = 600;

/** pi 的 bash 说明里讲超时的最后一句，换成 BASH_TIMEOUT_NOTE。 */
const PI_TIMEOUT_NOTE = "Optionally provide a timeout in seconds.";
const BASH_TIMEOUT_NOTE = `Commands time out after ${DEFAULT_BASH_TIMEOUT} seconds by default and ${MAX_BASH_TIMEOUT} seconds at most; set timeout for commands that need longer.`;

/** 和 pi 的 bash 参数一样（包括接受多余的参数），只改了 timeout 的说明。 */
const bashParameters = obj(
	{
		command: str({ description: "Bash command to execute" }),
		timeout: opt(
			num({
				description: `Timeout in seconds (optional, default ${DEFAULT_BASH_TIMEOUT}, maximum ${MAX_BASH_TIMEOUT})`,
			}),
		),
	},
	{ open: true },
);

/** 模型给的超时换成实际用的：没给时按默认值，超过上限按上限；其他值原样交给 pi 检查。 */
function bashTimeout(timeout: number | undefined): number {
	return timeout === undefined ? DEFAULT_BASH_TIMEOUT : Math.min(timeout, MAX_BASH_TIMEOUT);
}

/**
 * 把工具标成按顺序执行。一轮里只要有一个这样的调用，整轮按模型给出的顺序一个一个执行，
 * 免得"写脚本、再运行它"这类放在同一次回答里的调用先后颠倒。
 */
function sequential<Tool extends ToolRegistration>(tool: Tool): Tool {
	return { ...tool, executionMode: "sequential" };
}

/**
 * TGA 扩展。用 wrapTool 改装 pi 的 CodingTools：写、编辑、bash 按顺序执行；bash 另外补上默认超时、限制上限，
 * 说明跟着改。wrapTool 只按名字找要改装的工具，所以第一个参数新建的工具只用来提供名字（pi 的示例 29 也这样写）；
 * 改装的是对话实际用的那个工具。读保持 pi 的默认，只有读的一轮照常同时执行。
 */
export const TgaExtension = defineExtension<ToolRegistration>({
	name: "tga",
	wraps: [
		wrapTool(createWriteTool(), sequential),
		wrapTool(createEditTool(), sequential),
		wrapTool(createBashTool(), (bash) => ({
			...sequential(bash),
			description: bash.description.replace(PI_TIMEOUT_NOTE, BASH_TIMEOUT_NOTE),
			parameters: bashParameters,
			execute: (args, api, context) => bash.execute({ ...args, timeout: bashTimeout(args.timeout) }, api, context),
		})),
	],
});
