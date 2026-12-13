import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { mcpLines } from "../src/cli/ui/mcp-panel.ts";

describe("/mcp 面板", () => {
	it("区分未配置、首次校验失败和仍沿用旧权限", () => {
		expect(mcpLines({ items: [] })).toEqual(["未配置 MCP 服务。"]);
		const problems = ["mcpServers：缺少字段"];
		expect(mcpLines({ items: [], problems })).toEqual([
			"mcp.json 未生效。",
			"当前没有可用的 MCP 服务。",
			"  mcpServers：缺少字段",
		]);
		const lines = mcpLines({
			items: [{ name: "天气", type: "http", tools: 1, connected: true, problems: [] }],
			problems,
		});
		expect(lines[1]).toContain("原有权限仍在");
		expect(lines.at(-1)).toMatch(/天气 +HTTP +已连接 +1$/);
	});

	it("中英文服务按显示宽度对齐，零个工具和连接失败分开，诊断不能控制终端", () => {
		const lines = mcpLines({
			items: [
				{ name: "气象服务站", type: "http", connected: true, tools: 0, problems: ["未找到工具 typo"] },
				{ name: "a\x1b[2Jb", type: "stdio", connected: false, tools: 0, problems: ["连接\n失败\x1b[2J"] },
			],
		});
		expect(lines[1]).toMatch(/^气象服务站 +HTTP +已连接 +0$/);
		expect(lines[2]).toBe("  未找到工具 typo");
		expect(lines[3]).toMatch(/^ab +stdio +连接失败 +0$/);
		expect(visibleWidth(lines[1]!)).toBe(visibleWidth(lines[3]!));
		expect(lines[4]).toBe("  连接 失败");
	});
});
