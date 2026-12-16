// Router 的扩展 tga-router（阶段文档 C-1 的 6.1–6.3、6.6）：只有 Router（#1）选用，不在默认选用里（harness.ts）。
// 系统提示的两个片段（基本说明、TGA-Router.md）、唯一的工具 worker、派活任务，以及请求前的钩子：附上卡片、给用户消息加发送时间。
// Router 不带 TGA.md、笔记的说明、环境说明和 skill 的目录，也不附笔记：这些都在 TGA 扩展里，Router 不选用它。
import {
	CompactionTask,
	defineExtension,
	type Extension,
	GenerationTask,
	type Harness,
	hook,
	section,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { SYSTEM_TIME_ZONE } from "../../shared/time-parts.ts";
import { stampMessage } from "../extension.ts";
import { Cards } from "./cards.ts";
import { routerSummary } from "./compaction.ts";
import { dispatchTask } from "./dispatch.ts";
import { ROUTER_PROMPT, readRouterMd, routerMdSection } from "./prompt.ts";
import { createWorkerTool } from "./tool.ts";

/** Router 的扩展名。 */
export const ROUTER_EXTENSION = "tga-router";

/** Router 的扩展要用的东西：数据目录、写后端日志的函数、Harness 的时钟，以及打开以后的 Harness（卡片读各 worker 用）。 */
export type RouterOptions = {
	readonly dataDir: string;
	readonly log: (line: string) => void;
	readonly now: () => number;
	readonly harness: () => Harness;
};

/**
 * Router 的扩展：
 * - 片段 router：基本说明（ROUTER_PROMPT），内容固定；
 * - 片段 router_md：TGA-Router.md 的全文，读法和 TGA.md 一样（6.2）：每次准备请求时读一次，没有或只有空白时不放；
 *   读不了时抛错，pi-durable 沿用已经显示的内容，并报告 extension_error（后端日志记一行）；
 * - 工具 worker 和派活任务 tga.dispatch；
 * - beforeRequest 钩子：先附上卡片（Cards.attach()），再给用户消息加上发送时间（和 TGA 扩展的写法一样）；
 *   都只用于这一次请求，存储不变；
 * - beforeCompact 钩子（C-2 的 6.5）：Router 压缩时按 Router 专用的三栏说明写摘要（compaction.ts），写不成时
 *   抛错，这一次用 pi-durable 内置的摘要。只装在 Router 的扩展里，worker 压缩照旧。
 * 系统时区在建扩展时（后端启动时）读一次。
 */
export function routerExtension(options: RouterOptions): Extension<ToolRegistration> {
	const timeZone = SYSTEM_TIME_ZONE;
	const cards = new Cards({ ...options, timeZone });
	return defineExtension<ToolRegistration>({
		name: ROUTER_EXTENSION,
		tools: [createWorkerTool(timeZone)],
		tasks: [dispatchTask],
		sections: [
			section("router", () => ROUTER_PROMPT),
			section("router_md", async () => routerMdSection(await readRouterMd(options.dataDir))),
		],
		hooks: [
			hook(GenerationTask, {
				beforeRequest: async ({ messages }, api, context) => {
					const carded = await cards.attach(messages, api, context);
					return { messages: carded.map((message) => stampMessage(message, timeZone)) };
				},
			}),
			hook(CompactionTask, {
				beforeCompact: (compaction, api, context) =>
					routerSummary(compaction, api, context, { timeZone, log: options.log, now: options.now }),
			}),
		],
	});
}
