// 只在回环地址监听的 Streamable HTTP 服务。用真实请求检查握手、分页、调用和会话关闭。
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import { onTestFinished } from "vitest";
import type { ResultValue } from "../../src/protocol/messages.ts";
import type { TestClient } from "./test-client.ts";

/** 通过真实网关触发一次重载，后端只返回当前服务的公开状态。 */
export async function reload(client: TestClient): Promise<ResultValue["mcp"]> {
	const reply = await client.request({ type: "mcp" });
	if (!reply.ok) throw new Error(reply.error.message);
	return reply.value as ResultValue["mcp"];
}

type Request = {
	method: string;
	headers: IncomingHttpHeaders;
	params?: { cursor?: string; name?: string; arguments?: Record<string, unknown> };
};
type Response = { result?: unknown; error?: { code: number; message: string }; status?: number; redirect?: string };
type Answer = (request: Request) => Response | undefined | Promise<Response | undefined>;

/** 发出一条 MCP 回应。没有 id 的通知和 DELETE 直接确认，只有初始化返回会话编号。 */
function reply(res: ServerResponse, request: Request, id: number | undefined, response: Response): void {
	const { result, error, status, redirect } = response;
	if (request.method === "initialize") res.setHeader("mcp-session-id", "example-session");
	if (redirect) res.setHeader("location", redirect);
	res.writeHead(status ?? (id === undefined ? 202 : 200), { "content-type": "application/json" });
	res.end(id === undefined ? undefined : JSON.stringify({ jsonrpc: "2.0", id, result, error }));
}

/** 每个测试指定工具清单和调用结果。回调返回 undefined 时模拟一直没有回应。 */
export async function fakeMcp(answer: Answer) {
	const requests: Request[] = [];
	const interrupted: string[] = [];
	const server = createServer(async (req, res) => {
		const message = req.method === "DELETE" ? { method: "DELETE" } : JSON.parse(await text(req));
		const request: Request = { method: message.method, params: message.params, headers: req.headers };
		requests.push(request);
		res.on("close", () => {
			if (!res.writableEnded) interrupted.push(request.method);
		});
		let response: Response | undefined;
		if (request.method === "initialize") {
			response = {
				result: {
					protocolVersion: "2025-11-25",
					capabilities: { tools: {} },
					serverInfo: { name: "example", version: "1" },
				},
			};
		} else if (message.id === undefined) {
			response = {};
		} else {
			response = await answer(request);
		}
		if (response) reply(res, request, message.id, response);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	onTestFinished(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}/mcp`,
		requests,
		interrupted,
		/** 按到达顺序取服务端实际收到的工具调用。 */
		calls: () => requests.filter((req) => req.method === "tools/call").map((req) => req.params),
	};
}
