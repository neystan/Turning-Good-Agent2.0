// 启动和 /mcp 共用同一条重载队列。一次重载内，各个服务独立发现工具，不阻塞普通对话。
import { isDeepStrictEqual } from "node:util";
import { defineExtension, type Registry, type ToolRegistration } from "@earendil-works/pi-durable";
import {
	McpClient,
	McpConnectionClosedError,
	McpTimeoutError,
	type McpTransport,
	StreamableHttpTransport,
} from "@earendil-works/pi-mcp";
import type { McpStatus, ResultValue } from "../../protocol/messages.ts";
import { type McpConfig, readMcpConfig } from "./config.ts";
import { connectWithin, isConnectionFailure } from "./connect.ts";
import { stdioTransport } from "./stdio.ts";
import { mcpFailure, mcpTools } from "./tools.ts";

/** 连接、完整的分页发现、每次调用各自的上限，沿用 pi-mcp 默认的 30 秒。 */
const TIMEOUT_MS = 30_000;

type Service = {
	name: string;
	config: McpConfig;
	client: ServiceClient;
	connected: boolean;
	tools: Map<string, ToolRegistration>;
	problems: string[];
	running: number;
};

/** pi-mcp 第一次 close 就会摘掉传输层。握手超时、连接失败、关后端相遇时，都要等同一次进程退出。 */
class ServiceClient extends McpClient {
	#closing?: Promise<void>;

	/** 重复关闭也等到传输层清理完毕。 */
	override close(): Promise<void> {
		this.#closing ??= super.close();
		return this.#closing;
	}
}

/** 按配置顺序保存当前服务。已撤下但还有调用在途的连接也由后端负责关停。 */
export class McpServices {
	#services = new Map<string, Service>();
	readonly #live = new Set<ServiceClient>();
	readonly #dataDir: string;
	readonly #registry: Registry;
	readonly #log: (line: string) => void;
	readonly #timeoutMs: number;
	readonly #sandbox: string | undefined;
	#queue: Promise<unknown> = Promise.resolve();
	#closed = false;

	/** sandbox 与执行环境使用同一个容器名。测试可以缩短超时。 */
	constructor(
		dataDir: string,
		registry: Registry,
		log: (line: string) => void,
		options: { sandbox?: string; timeoutMs?: number } = {},
	) {
		this.#dataDir = dataDir;
		this.#registry = registry;
		this.#log = log;
		this.#timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
		this.#sandbox = options.sandbox;
	}

	/** 整次重载排队，包括读文件。前一次失败也不妨碍下一次重试。 */
	reload(): Promise<ResultValue["mcp"]> {
		const run = this.#queue.then(() => this.#reload());
		this.#queue = run.catch(() => {});
		return run;
	}

	/** 只给 CLI 发送状态和诊断，不下发配置或第三方服务的错误原文。 */
	#status(): McpStatus[] {
		return Array.from(this.#services.values(), ({ name, config, connected, tools, problems }) => ({
			name,
			type: config.type ?? "stdio",
			connected,
			tools: tools.size,
			problems,
		}));
	}

	/** 先整份校验。合法配置立即撤掉旧权限，再等新服务就绪，连接失败也不回滚撤权。 */
	async #reload(): Promise<ResultValue["mcp"]> {
		if (this.#closed) return { items: [] };
		const config = await readMcpConfig(this.#dataDir);
		if (this.#closed) return { items: [] };
		if (!config.ok) {
			for (const problem of config.problems) this.#log(`mcp.json 有问题：${problem}`);
			return { items: this.#status(), problems: config.problems };
		}

		const previous = this.#services;
		const next = new Map<string, Service>();
		for (const [name, server] of Object.entries(config.value)) {
			const current = previous.get(name);
			if (current?.connected && isDeepStrictEqual(current.config, server)) {
				next.set(name, current);
			} else {
				const client = new ServiceClient({ name: "tgagent", version: "1.0", requestTimeoutMs: this.#timeoutMs });
				this.#live.add(client);
				next.set(name, {
					name,
					config: server,
					client,
					connected: false,
					tools: new Map(),
					problems: [],
					running: 0,
				});
			}
		}
		this.#services = next;
		const closing = [];
		for (const [name, service] of previous) {
			if (service !== next.get(name) && service.connected) closing.push(this.#retire(service));
		}
		if (closing.length) this.#publish();
		await Promise.all([...closing, ...Array.from(next.values(), (service) => this.#discover(service))]);
		return { items: this.#status() };
	}

	/** 按配置选择连接。HTTP 不跟随重定向，防止把自定义鉴权头转发给其他地址。 */
	async #transport(config: McpConfig): Promise<McpTransport> {
		if ("command" in config) return stdioTransport(config, this.#sandbox);
		return new StreamableHttpTransport({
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
	}

	/** 用一个扩展整体替换工具。名称冲突时保留其他服务已发布的工具。 */
	#publish(): boolean {
		const all = Array.from(this.#services.values()).flatMap((item) => Array.from(item.tools.values()));
		if (new Set(all.map((tool) => tool.name)).size !== all.length) return false;
		this.#registry.install(defineExtension({ name: "tga-mcp", tools: all }));
		return true;
	}

	/** 正常连接只重新取清单。全部分页到齐后才更新这个服务的工具和诊断。 */
	async #discover(service: Service): Promise<void> {
		const { name, config, client } = service;
		const reused = service.connected;
		try {
			if (!reused) {
				const transport = await this.#transport(config);
				if (this.#closed) return;
				await connectWithin(client, transport, this.#timeoutMs);
				client.onClose(() => {
					if (!this.#closed && service.connected) void this.#fail(service, "连接已关闭，已移除该服务的工具");
				});
			}
			const signal = AbortSignal.timeout(this.#timeoutMs);
			const tools = await client.listTools({ signal }).catch((error: unknown) => {
				throw signal.aborted ? new McpTimeoutError(this.#timeoutMs) : error;
			});
			if (this.#closed || (reused && !service.connected)) return;
			if (client.connectionState !== "connected") throw new McpConnectionClosedError();
			service.problems = [];
			service.tools = mcpTools(name, config, (...args) => this.#invoke(service, ...args), tools, service.problems);
			service.connected = true;
			if (!this.#publish()) {
				service.tools.clear();
				service.problems.push("工具名冲突，未启用该服务");
				this.#publish();
			}
			for (const problem of service.problems) this.#log(`MCP ${name}：${problem}`);
		} catch (error) {
			if (this.#closed || (reused && !service.connected)) return;
			const hint =
				"command" in config
					? this.#sandbox === undefined
						? "，请检查本机启动命令"
						: "，请检查容器状态和容器内的启动命令"
					: "";
			await this.#fail(service, mcpFailure(error) + hint);
		}
	}

	/** 模型可能还拿着旧清单。核对连接身份和当前工具原名后立即发出，失败也不重发。 */
	async #invoke(service: Service, ...[name, args, options]: Parameters<McpClient["callTool"]>) {
		if (
			this.#closed ||
			this.#services.get(service.name) !== service ||
			!service.connected ||
			!service.tools.has(name)
		) {
			throw new McpConnectionClosedError();
		}
		service.running++;
		try {
			return await service.client.callTool(name, args, options);
		} catch (error) {
			if (!this.#closed && service.connected && isConnectionFailure(error) && !options?.signal?.aborted) {
				void this.#fail(service, mcpFailure(error));
			}
			throw error;
		} finally {
			service.running--;
			if (!service.connected && service.running === 0) void this.#release(service.client);
		}
	}

	/** 断线或发现失败时保留诊断，下一次 /mcp 为该服务新建连接。 */
	#fail(service: Service, problem: string): Promise<void> {
		service.problems = [problem];
		this.#log(`MCP ${service.name}：${problem}`);
		const closing = this.#retire(service);
		this.#publish();
		return closing;
	}

	/** 同步撤权，有在途调用的连接交给最后一个调用释放。 */
	async #retire(service: Service): Promise<void> {
		service.connected = false;
		service.tools.clear();
		if (service.running === 0) await this.#release(service.client);
	}

	/** 关闭完成前继续跟踪这个连接，确保此时关停后端也会等到它退出。 */
	async #release(client: ServiceClient): Promise<void> {
		await client.close().catch(() => {});
		this.#live.delete(client);
	}

	/** 同时中止连接中的服务、当前会话和等待最后一个调用结束的旧连接。 */
	async close(): Promise<void> {
		this.#closed = true;
		await Promise.allSettled(Array.from(this.#live, (client) => client.close()));
		this.#live.clear();
		this.#services.clear();
	}
}
