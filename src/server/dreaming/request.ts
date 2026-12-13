// 两阶段都只发一条材料和任务说明，不复用聊天会话、工具或缓存。
import type { Context } from "@earendil-works/chord";
import type { Api, AssistantMessage, Model, Models, Usage } from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { isRetryableAssistantError, retryAssistantCall } from "@earendil-works/pi-ai/utils/retry";
import { DEFAULT_RETRY_POLICY } from "@earendil-works/pi-durable";

type Request<T> = {
	enabled?: (() => Promise<boolean>) | undefined;
	models: Models;
	model: Model<Api>;
	now: () => number;
	usage: (Usage | undefined)[];
	output: number;
	instructions: string;
	correction: string;
	content: string;
	validate: (value: unknown) => T | undefined;
};

/** 只解析正常结束的回答。思考不算结果，工具调用和不完整的 JSON 都不能当作空方案。 */
function parse(response: AssistantMessage): unknown {
	if (response.stopReason !== "stop" || response.content.some((block) => block.type === "toolCall")) return;
	const text = response.content
		.map((block) => (block.type === "text" ? block.text : ""))
		.join("")
		.trim();
	// 只接受整段包在单个围栏里的 JSON，围栏外的解释和多段结果仍按格式错误处理。
	const fenced = /^`{3}(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n`{3}$/i.exec(text);
	try {
		return JSON.parse(fenced?.[1] ?? text);
	} catch {
		return;
	}
}

/** 网络重试交给 pi。超限或截断交回调用方拆分，格式或权限校验失败只纠正一次。每次响应分别计量。 */
export async function requestJson<T>(request: Request<T>, context: Context) {
	const { model, models, content, usage, output, now, instructions, correction, validate } = request;
	let disabled = false;
	for (const correct of [false, true]) {
		const response = await retryAssistantCall(
			async () => {
				context.abortSignal?.throwIfAborted();
				if (request.enabled && !(await request.enabled())) {
					disabled = true;
					throw new Error("已关闭记忆整理");
				}
				const reply = await models.completeSimple(
					model,
					{
						systemPrompt: correct ? instructions + correction : instructions,
						messages: [{ role: "user", content, timestamp: now() }],
					},
					{
						signal: context.abortSignal,
						telemetry: context.telemetry,
						maxTokens: output,
						maxRetries: 0,
						cacheRetention: "none",
					},
				);
				usage.push(reply.usage);
				return reply;
			},
			DEFAULT_RETRY_POLICY,
			context.abortSignal,
		).catch(() => undefined);
		context.abortSignal?.throwIfAborted();
		if (disabled) return { kind: "stop", reason: "已关闭记忆整理" } as const;
		if (!response) {
			// 厂商适配器也可能在返回响应前直接抛出异常。保留调用次数，不猜测用量。
			usage.push(undefined);
			return { kind: "stop", reason: "整理模型未返回响应" } as const;
		}
		if (response.stopReason === "length" || isContextOverflow(response, model.contextWindow))
			return { kind: "split" } as const;
		if (response.stopReason === "aborted") return { kind: "stop", reason: "记忆整理被中断" } as const;
		if (response.stopReason === "error") {
			if (isRetryableAssistantError(response)) return { kind: "failed", reason: "模型重试后仍失败" } as const;
			return { kind: "stop", reason: "整理模型请求失败，无法重试" } as const;
		}
		const value = validate(parse(response));
		if (value !== undefined) return { kind: "ok", value } as const;
	}
	return { kind: "failed", reason: "模型结果未通过校验" } as const;
}
