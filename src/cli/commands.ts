// 斜杠命令：解析输入框提交的文字，以及命令菜单的补全来源。
import { type AutocompleteProvider, CombinedAutocompleteProvider, type SlashCommand } from "@earendil-works/pi-tui";
import type { ModelRef } from "../protocol/messages.ts";

/** 解析的结果：普通消息、命令（/model add 和 /model dream 各算一种），或者参数不对（badArgs，附上用法）。 */
export type Command =
	| { readonly kind: "message" }
	| { readonly kind: "new" }
	| { readonly kind: "list" }
	| { readonly kind: "switch"; readonly conversationId?: number }
	| { readonly kind: "model"; readonly model?: ModelRef }
	| { readonly kind: "dreamModel"; readonly off?: true }
	| { readonly kind: "addProvider" }
	| { readonly kind: "usage" }
	| { readonly kind: "tasks" }
	| { readonly kind: "mcp" }
	| { readonly kind: "badArgs"; readonly hint: string };

/** 七个命令的名字（不带 /）、参数提示和说明。命令菜单按这个顺序列出。 */
const COMMANDS: readonly SlashCommand[] = [
	{ name: "new", description: "新建对话" },
	{ name: "list", description: "列出对话，选一个切换过去" },
	{ name: "switch", argumentHint: "[编号]", description: "切换到这个编号的对话；不带编号时同 /list" },
	{
		name: "model",
		argumentHint: "[厂商/模型]",
		description: "换模型；/model add 加厂商；/model dream 选整理模型，off 关闭",
	},
	{ name: "usage", description: "看用量：本对话按模型分开的 token 和费用，所有对话的合计" },
	{ name: "tasks", description: "看后台在干什么：定时任务、后台命令、在干活的子 agent" },
	{ name: "mcp", description: "重载所有对话共用的 MCP 服务，查看连接状态和可用工具数" },
];

/** 参数不对时给出的用法。 */
const USAGE: Readonly<Record<"new" | "list" | "switch" | "model" | "usage" | "tasks" | "mcp", string>> = {
	new: "用法：/new（不带参数）",
	list: "用法：/list（不带参数）",
	switch: "用法：/switch [编号]，例如 /switch 41",
	model: "用法：/model [厂商/模型]，或 /model add、/model dream [off]",
	usage: "用法：/usage（不带参数）",
	tasks: "用法：/tasks（不带参数）",
	mcp: "用法：/mcp（不带参数）",
};

/**
 * 解析输入框提交的文字。/ 前面没有文字（只有空格或空行）、并且第一个词是 /new、/list、/switch、/model、/usage、/tasks、/mcp 之一时
 * 才是命令；其他一律当普通消息，包括"/etc 是什么"这种以 / 开头的消息。命令名对、参数不对时给出用法，不当消息发出。
 */
export function parseCommand(text: string): Command {
	const match = /^\/(\S+)\s*([\s\S]*)$/.exec(text.trim());
	if (match === null) return { kind: "message" };
	const [, name = "", args = ""] = match;
	switch (name) {
		case "new":
		case "list":
		case "usage":
		case "tasks":
		case "mcp":
			return args === "" ? { kind: name } : { kind: "badArgs", hint: USAGE[name] };
		case "switch": {
			if (args === "") return { kind: "switch" };
			// 编号写成 41 或 #41 都可以，列表里显示的就是 #41。
			const digits = /^#?([1-9]\d*)$/.exec(args)?.[1];
			const conversationId = digits === undefined ? Number.NaN : Number(digits);
			return Number.isSafeInteger(conversationId)
				? { kind: "switch", conversationId }
				: { kind: "badArgs", hint: USAGE.switch };
		}
		case "model": {
			if (args === "") return { kind: "model" };
			if (args === "add") return { kind: "addProvider" };
			if (args === "dream") return { kind: "dreamModel" };
			if (/^dream\s+off$/.test(args)) return { kind: "dreamModel", off: true };
			// 在第一个 / 处分开：厂商名里没有 /，模型 ID 里可以有，比如 openrouter/anthropic/claude-…。
			const parts = /^([^\s/]+)\/(\S+)$/.exec(args);
			if (parts === null) return { kind: "badArgs", hint: USAGE.model };
			const [, provider = "", modelId = ""] = parts;
			return { kind: "model", model: { provider, modelId } };
		}
		default:
			return { kind: "message" };
	}
}

/**
 * 命令菜单的补全来源：命令名的补全交给 pi-tui 的 CombinedAutocompleteProvider，外面包一层，只在以 / 开头时给出补全。
 * 不接它的文件路径补全：那补全的是 CLI 这台电脑上的文件，和后端无关。光标不在命令名上时按 Tab，
 * 输入框会强制（force）请求文件路径补全，这种请求一律不给。菜单只在第一行弹出，这是 pi-tui 输入框自己的规定。
 */
export function commandAutocomplete(): AutocompleteProvider {
	const inner = new CombinedAutocompleteProvider([...COMMANDS], "");
	return {
		/** 光标前的文字以 / 开头、并且不是强制请求时，交给 pi-tui 给出命令名的补全；其他情况没有补全。 */
		async getSuggestions(lines, cursorLine, cursorCol, options) {
			const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
			if (options.force === true || !before.trimStart().startsWith("/")) return null;
			return inner.getSuggestions(lines, cursorLine, cursorCol, options);
		},
		/** 选中一项后补全命令名，交给 pi-tui。 */
		applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
			return inner.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
		},
	};
}
