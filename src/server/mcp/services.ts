// 后端共用的 MCP 服务。启动时分别发现工具，慢服务不挡网关、其他服务或正在进行的对话。
import { defineExtension, type Registry, type ToolRegistration } from "@earendil-works/pi-durable";
import { McpClient, McpTimeoutError, StreamableHttpTransport } from "@earendil-works/pi-mcp";
import { type McpConfig, readMcpConfig } from "./config.ts";
import { connectWithin } from "./connect.ts";
import { mcpFailure, mcpTools } from "./tools.ts";

/** 连接、完整的分页发现、每次调用各自的上限，沿用 pi-mcp 默认的 30 秒。 */
const TIMEOUT_MS = 30_000;
type Service = { client: McpClient; tools: ToolRegistration[] };

/** 保留开发者配置的顺序。发现工具后整体替换独立的扩展，不改变 TGA 内置工具。 */
export class McpServices {
	readonly #services = new Map<string, Service>();
	readonly #log: (line: string) => void;
	readonly #timeoutMs: number;
	#closed = false;

	/** 测试用较短的超时模拟无回应的服务。 */
	constructor(log: (line: string) => void, timeoutMs = TIMEOUT_MS) {
		this.#log = log;
		this.#timeoutMs = timeoutMs;
	}

	/** 配置缺失时无事可做。校验失败只记录诊断，后端照常工作。 */
	async start(dataDir: string, registry: Registry): Promise<void> {
		const config = await readMcpConfig(dataDir);
		if (this.#closed) return;
		if (!config.ok) {
			for (const problem of config.problems) this.#log(`mcp.json 有问题：${problem}`);
			return;
		}
		await Promise.all(Object.entries(config.value).map(([name, server]) => this.#discover(name, server, registry)));
	}

	/** 不跟随重定向，防止将自定义鉴权头转发给其他地址。清单要等所有分页都成功才发布。 */
	async #discover(name: string, config: McpConfig, registry: Registry): Promise<void> {
		const client = new McpClient({ name: "tgagent", version: "1.0", requestTimeoutMs: this.#timeoutMs });
		const service: Service = { client, tools: [] };
		this.#services.set(name, service);
		try {
			const transport = new StreamableHttpTransport({
				url: config.url,
				headers: config.headers,
				openGetStream: false,
				// pi-mcp 取消单次调用时只停止等待、通知对方。给底层请求也设上限，避免无回应的连接积累。
				fetch: (input, init) => {
					const timeout = AbortSignal.timeout(this.#timeoutMs);
					const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
					return fetch(input, { ...init, signal, redirect: "error" });
				},
			});
			await connectWithin(client, transport, this.#timeoutMs);
			const signal = AbortSignal.timeout(this.#timeoutMs);
			const tools = await client.listTools({ signal }).catch((error: unknown) => {
				throw signal.aborted ? new McpTimeoutError(this.#timeoutMs) : error;
			});
			if (this.#closed) return;
			service.tools = mcpTools(name, config, client, tools, this.#log);
			const all = Array.from(this.#services.values()).flatMap((item) => item.tools);
			if (new Set(all.map((tool) => tool.name)).size !== all.length) {
				this.#log(`MCP ${name}：工具名冲突，未启用该服务`);
				service.tools = [];
				return;
			}
			registry.install(defineExtension({ name: "tga-mcp", tools: all }));
		} catch (error) {
			this.#services.delete(name);
			if (!this.#closed) this.#log(`MCP ${name}：${mcpFailure(error)}`);
			await client.close().catch(() => {});
		}
	}

	/** 关停时同时中止连接中的服务和已有会话，防止晚到的清单再次注册。 */
	async close(): Promise<void> {
		this.#closed = true;
		await Promise.allSettled(Array.from(this.#services.values(), (service) => service.client.close()));
		this.#services.clear();
	}
}
