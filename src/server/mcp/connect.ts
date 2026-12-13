// 内置 Exa 搜索和开发者配置的 MCP 服务共用的握手超时与断线判断。
import {
	type McpClient,
	McpConnectionClosedError,
	McpSessionExpiredError,
	McpTimeoutError,
	type McpTransport,
} from "@earendil-works/pi-mcp";

/** 连接被关闭、会话过期或网络错误（Node 的 fetch 报成 TypeError）后需要新连接。是否重发由调用方决定。 */
export function isConnectionFailure(error: unknown): boolean {
	return (
		error instanceof McpConnectionClosedError || error instanceof McpSessionExpiredError || error instanceof TypeError
	);
}

/**
 * 连接 client，整个过程（initialize 和之后的 notifications/initialized）最多等 timeoutMs。pi-mcp 只给 initialize
 * 设了超时，那条通知没有：网络卡住（不断开也不回包）时，要等 Node fetch 自己的超时（全仓审阅第 20 项）。
 * 到时关闭客户端，传输层随之中止还没发完的请求；按请求超时出错，出错说明和请求超时一样，不算连接层面的失败，不重试。
 */
export async function connectWithin(client: McpClient, transport: McpTransport, timeoutMs: number): Promise<void> {
	let timer: NodeJS.Timeout | undefined;
	const timedOut = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			reject(new McpTimeoutError(timeoutMs));
			client.close().catch(() => {});
		}, timeoutMs);
	});
	try {
		// race 同时等着两边：超时以后 connect 才出错，也不会成为未处理的拒绝。
		await Promise.race([client.connect(transport), timedOut]);
	} finally {
		clearTimeout(timer);
	}
}
