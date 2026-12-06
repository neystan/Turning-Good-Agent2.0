// 测试用的假模型：pi-ai 的 fauxProvider，不发网络请求，也不需要密钥。
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import type { ModelSetup } from "../../src/server/models.ts";

/** 注册假厂商 faux 和它的两个模型 faux-1、faux-2，默认模型由参数指定。 */
export function fauxModels(defaultModelId: "faux-1" | "faux-2" = "faux-1"): ModelSetup {
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }, { id: "faux-2" }] });
	const models = createModels();
	models.setProvider(faux.provider);
	return { models, defaultModel: { provider: "faux", modelId: defaultModelId } };
}
