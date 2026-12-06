// 测试用的假模型：pi-ai 的 fauxProvider，不发网络请求，也不需要密钥。
import { createModels, type FauxProviderHandle, fauxProvider } from "@earendil-works/pi-ai";
import type { ModelSetup } from "../../src/server/models.ts";

export type FauxOptions = {
	/** 默认模型，默认 faux-1。 */
	defaultModel?: "faux-1" | "faux-2";
	/** 两个模型的上下文窗口，默认 128000。 */
	contextWindow?: number;
	/** 吐字速度（每秒多少 token）；不设时一次吐完。 */
	tokensPerSecond?: number;
};

/** 假模型和它的控制柄：用 faux.setResponses() 预设回答。 */
export type FauxSetup = ModelSetup & { faux: FauxProviderHandle };

/** 注册假厂商 faux 和它的两个模型 faux-1、faux-2。 */
export function fauxModels(options: FauxOptions = {}): FauxSetup {
	const { contextWindow } = options;
	const faux = fauxProvider({
		provider: "faux",
		models: [
			{ id: "faux-1", contextWindow },
			{ id: "faux-2", contextWindow },
		],
		tokensPerSecond: options.tokensPerSecond,
	});
	const models = createModels();
	models.setProvider(faux.provider);
	return { models, defaultModel: { provider: "faux", modelId: options.defaultModel ?? "faux-1" }, faux };
}
