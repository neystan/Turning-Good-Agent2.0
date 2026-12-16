// MCP 工具只按服务提供的原名放行。模型看到的短名称只用来注册，调用不从它反推服务或工具。
import { createHash } from "node:crypto";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import {
	type LlmContent,
	type McpClient,
	McpConnectionClosedError,
	McpError,
	McpHttpError,
	McpTimeoutError,
	type Tool,
	toLlmContent,
} from "@earendil-works/pi-mcp";
import { arr, compile, lit, map, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import type { McpDetails } from "../../protocol/details.ts";
import type { McpConfig } from "./config.ts";

/** pi-mcp 只检查 inputSchema 是对象。发给模型前还要检查参数表的形状，保留其余 JSON Schema 约束。 */
const inputSchema = compile(
	obj({ type: lit("object"), properties: opt(map(unknown())), required: opt(arr(str())) }, { open: true }),
);

/** 厂商一般只接受 64 个英数字、下划线或短横线。改过的名称附上原名摘要，防止改名或截短后指向其他工具。 */
function modelName(server: string, tool: string): string {
	const full = `mcp__${server}__${tool}`;
	if (/^[a-zA-Z0-9_-]{1,64}$/.test(full) && !server.includes("__") && !server.endsWith("_")) return full;
	const suffix = createHash("sha256")
		.update(JSON.stringify([server, tool]))
		.digest("hex")
		.slice(0, 12);
	return `${full.replace(/[^a-zA-Z0-9_-]/gu, "_").slice(0, 51)}_${suffix}`;
}

/** 协议异常可能带请求头、远端正文或 URL，只返回分类和状态码。 */
export function mcpFailure(error: unknown): string {
	if (error instanceof McpTimeoutError || (error instanceof DOMException && error.name === "TimeoutError")) {
		return "MCP 请求超时";
	}
	if (error instanceof McpHttpError) return `MCP 服务返回 HTTP ${error.status}`;
	if (error instanceof McpConnectionClosedError) return "MCP 连接已关闭";
	if (error instanceof McpError) return `MCP 协议错误（${error.code}）`;
	return "MCP 连接失败或回应格式不对";
}

/** 给 CLI 一行简短预览，避免把整段结果再存一遍。 */
function preview(output: LlmContent[], failed: boolean): string {
	for (const item of output) {
		if (item.type === "image") return "返回了图片";
		const text = item.text.trim();
		if (!text) continue;
		const first = /^[^\r\n]{0,200}/u.exec(text)![0];
		return first === text ? first : `${first}…`;
	}
	return failed ? "MCP 工具执行失败" : "没有返回内容";
}

/** 由 pi-durable 按原始参数结构校验，调用不自动重发，重启时沿用默认的不可重放策略。 */
function mcpTool(server: string, tool: Tool, invoke: McpClient["callTool"]): ToolRegistration {
	const parameters = { properties: {}, ...tool.inputSchema, type: "object" };
	compile(parameters);
	return defineTool({
		name: modelName(server, tool.name),
		description: tool.description || tool.name,
		parameters,
		// 第三方工具可能写入外部系统，同一轮按模型给的顺序执行。
		executionMode: "sequential",
		/** 只向所属服务发出一次调用，逐块检查转换结果，避免损坏的内容随对话传给模型。 */
		async execute(args, _api, context) {
			try {
				const result = await invoke(tool.name, args as Record<string, unknown>, {
					signal: context.abortSignal,
				});
				if (result.isError !== undefined && typeof result.isError !== "boolean") {
					throw new Error("工具错误标记格式不对");
				}
				const output = toLlmContent(result);
				for (const item of output) {
					if (
						item.type === "text"
							? typeof item.text !== "string"
							: typeof item.data !== "string" || typeof item.mimeType !== "string"
					) {
						throw new Error("工具结果格式不对");
					}
				}
				const isError = result.isError === true;
				return { output, isError, details: { mcpPreview: preview(output, isError) } satisfies McpDetails };
			} catch (error) {
				throw new Error(context.abortSignal?.aborted ? "已中止" : mcpFailure(error));
			}
		},
	});
}

/** 先筛选，后生成模型工具。保留以原名为键的清单，实际发出调用前还要用它核对权限。 */
export function mcpTools(
	server: string,
	config: McpConfig,
	invoke: McpClient["callTool"],
	tools: Tool[],
	problems: string[],
): Map<string, ToolRegistration> {
	const allowed = config.enabledTools && new Set(config.enabledTools);
	const found = new Set<string>();
	const registered = new Map<string, ToolRegistration>();
	for (const tool of tools) {
		if (allowed && !allowed.has(tool.name)) continue;
		if (found.has(tool.name)) {
			problems.push("工具原名重复，未启用该服务");
			return new Map();
		}
		found.add(tool.name);
		try {
			if (
				!tool.name.trim() ||
				!inputSchema.check(tool.inputSchema) ||
				(tool.description !== undefined && typeof tool.description !== "string")
			) {
				throw new Error("工具格式不对");
			}
			registered.set(tool.name, mcpTool(server, tool, invoke));
		} catch {
			problems.push("工具说明或参数结构无效，已跳过该工具");
		}
	}
	for (const name of allowed ?? []) {
		if (!found.has(name)) problems.push(`未找到工具 ${name.replace(/[\p{Cc}\p{Cf}]/gu, "")}`);
	}
	return registered;
}
