// 只用 Node 内置模块，既能在本机跑，也能直接复制进测试容器。只报告虚构凭据是否匹配。
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [mode, ...args] = process.argv.slice(2);
const { TGA_EXAMPLE_A, TGA_EXAMPLE_B, TGA_PARENT_ONLY } = process.env;
const credential =
	TGA_EXAMPLE_A === "FICTIONAL_B11_ONLY" && !TGA_EXAMPLE_B
		? "A"
		: TGA_EXAMPLE_B === "sample\nvalue = 乙" && !TGA_EXAMPLE_A
			? "B"
			: "无";
process.stderr.write(`虚构诊断 ${TGA_EXAMPLE_A ?? TGA_EXAMPLE_B ?? "无"}\n`);

let descendant;
if (mode === "stubborn" || mode === "silent") {
	// 故意不响应标准输入关闭和 SIGTERM，验证强制清理。
	process.on("SIGTERM", () => {});
	setInterval(() => {}, 1000);
	if (mode === "stubborn") {
		descendant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	}
}

let waiting;
let cancelled = 0;
const calls = [];
/** 输出一条 JSON-RPC 消息。 */
function reply(id, result) {
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
	const { method, params, id } = JSON.parse(line);
	if (method === "initialize") {
		if (mode === "silent") {
			writeFileSync(args[0], String(process.pid));
			continue;
		}
		reply(id, {
			protocolVersion: "2025-11-25",
			capabilities: { tools: {} },
			serverInfo: { name: "example", version: "1" },
		});
	} else if (method === "tools/list") {
		reply(id, { tools: ["lookup", "wait", "quit"].map((name) => ({ name, inputSchema: { type: "object" } })) });
	} else if (method === "notifications/cancelled" && params.requestId === waiting) {
		waiting = undefined;
		cancelled++;
	} else if (method === "tools/call") {
		calls.push(params.name);
		if (params.name === "quit") process.exit(1);
		if (params.name === "wait") {
			waiting = id;
			continue;
		}
		reply(id, {
			structuredContent: {
				credential,
				parentLeaked: TGA_PARENT_ONLY !== undefined,
				args,
				calls,
				cancelled,
				pid: process.pid,
				child: descendant?.pid,
				container: existsSync("/run/.containerenv"),
				query: params.arguments?.query,
			},
		});
	}
}
