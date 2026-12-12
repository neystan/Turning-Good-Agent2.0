// 测试用：在临时数据目录里启动后端（端口由系统分配），测试结束时自动关闭并删除目录。
// startTestServer 用假模型；startFileServer 读真的 models.json，厂商用虚构的地址和密钥，不请求模型。
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FauxProviderHandle } from "@earendil-works/pi-ai";
import { onTestFinished } from "vitest";
import type { ClientOptions } from "ws";
import { type Server, type ServerOptions, startServer } from "../../src/server/serve.ts";
import { type FauxOptions, fauxModels } from "./faux-models.ts";
import { connect, type TestClient } from "./test-client.ts";

export type TestServer = {
	readonly server: Server;
	/** 假模型的控制柄：用 faux.setResponses() 预设回答。 */
	readonly faux: FauxProviderHandle;
	readonly dataDir: string;
	/** 后端写的日志，按顺序。 */
	readonly logs: readonly string[];
	/** 用正确的令牌连接这个后端。 */
	connect(options?: ClientOptions): Promise<TestClient>;
};

/**
 * 启动一个测试用的后端。web 是网页工具的测试参数：fetch 见 fake-site.ts 的 webOptions，exa 见 fake-exa.ts。
 * sandbox 是容器名，给了就是容器模式。prepare 在启动之前对临时数据目录做准备（比如放好文件、建链接）。
 * 只能在测试函数里调用。
 */
export async function startTestServer(
	options: FauxOptions &
		Pick<ServerOptions, "web" | "sandbox"> & { prepare?: (dataDir: string) => Promise<void> } = {},
): Promise<TestServer> {
	const dataDir = await mkdtemp(join(tmpdir(), "tga-gateway-"));
	const setup = fauxModels(options);
	const logs: string[] = [];
	await options.prepare?.(dataDir);
	const server = await startServer({
		dataDir,
		port: 0,
		models: setup,
		web: options.web,
		sandbox: options.sandbox,
		log: (line) => logs.push(line),
	});
	onTestFinished(async () => {
		await server.close();
		await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
	});
	return {
		server,
		faux: setup.faux,
		dataDir,
		logs,
		connect: (clientOptions) => connect(server.port, server.token, clientOptions),
	};
}

export type FileServer = {
	readonly server: Server;
	readonly dataDir: string;
	/** 数据目录里的 models.json。 */
	readonly modelsPath: string;
	/** 后端写的日志，按顺序。 */
	readonly logs: readonly string[];
	/** 把一个值写成 models.json（两格缩进），用来模拟手工改文件。 */
	writeModels(value: unknown): Promise<void>;
	/** 用正确的令牌连接这个后端。 */
	connect(options?: ClientOptions): Promise<TestClient>;
};

/** 在临时数据目录里写好 models.json，再启动后端：读这个文件，不用假模型。只能在测试函数里调用。 */
export async function startFileServer(models: unknown): Promise<FileServer> {
	const dataDir = await mkdtemp(join(tmpdir(), "tga-file-"));
	const modelsPath = join(dataDir, "models.json");
	const writeModels = (value: unknown) => writeFile(modelsPath, JSON.stringify(value, null, 2));
	const logs: string[] = [];
	let server: Server | undefined;
	// 先登记清理：启动失败时也删掉临时目录。
	onTestFinished(async () => {
		await server?.close();
		await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
	});
	await writeModels(models);
	const started = await startServer({ dataDir, port: 0, log: (line) => logs.push(line) });
	server = started;
	return {
		server: started,
		dataDir,
		modelsPath,
		logs,
		writeModels,
		connect: (clientOptions) => connect(started.port, started.token, clientOptions),
	};
}
