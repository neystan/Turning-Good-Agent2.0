// 测试用：在临时数据目录里用假模型启动后端（端口由系统分配），测试结束时自动关闭并删除目录。
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FauxProviderHandle } from "@earendil-works/pi-ai";
import { onTestFinished } from "vitest";
import type { ClientOptions } from "ws";
import { type Server, startServer } from "../../src/server/serve.ts";
import { type FauxOptions, fauxModels } from "./faux-models.ts";
import { connect, type TestClient } from "./test-client.ts";

export type TestServer = {
	readonly server: Server;
	/** 假模型的控制柄：用 faux.setResponses() 预设回答。 */
	readonly faux: FauxProviderHandle;
	readonly dataDir: string;
	/** 用正确的令牌连接这个后端。 */
	connect(options?: ClientOptions): Promise<TestClient>;
};

/** 启动一个测试用的后端。只能在测试函数里调用。 */
export async function startTestServer(options: FauxOptions = {}): Promise<TestServer> {
	const dataDir = await mkdtemp(join(tmpdir(), "tga-gateway-"));
	const setup = fauxModels(options);
	const server = await startServer({ dataDir, port: 0, models: setup });
	onTestFinished(async () => {
		await server.close();
		await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
	});
	return {
		server,
		faux: setup.faux,
		dataDir,
		connect: (clientOptions) => connect(server.port, server.token, clientOptions),
	};
}
