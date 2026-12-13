// /mcp 展示后端当前有效的服务。整份配置没通过校验时，先提醒用户撤权没有生效。
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ResultValue } from "../../protocol/messages.ts";
import { padColumn } from "./info-panel.ts";
import { safeText } from "./render.ts";

/** 服务名和诊断只占一行，避免控制序列或换行改变面板内容。 */
function singleLine(text: string): string {
	return safeText(text).replaceAll("\n", " ");
}

/** 连接失败和连接正常但没有可用工具分开显示。长名称不能把整张表的状态挤出终端。 */
export function mcpLines({ items, problems }: ResultValue["mcp"]): string[] {
	const lines: string[] = [];
	if (problems) {
		lines.push("mcp.json 未生效。");
		if (items.length) lines.push("原有权限仍在，仍使用上次有效配置。");
		else lines.push("当前没有可用的 MCP 服务。");
		for (const problem of problems) lines.push(`  ${singleLine(problem)}`);
	}
	if (!items.length) return problems ? lines : ["未配置 MCP 服务。"];
	const names = items.map((item) => singleLine(item.name));
	const width = Math.min(24, Math.max(visibleWidth("MCP 服务"), ...names.map((name) => visibleWidth(name))));
	lines.push(`${padColumn("MCP 服务", width)}  类型   连接状态  可用工具`);
	for (const [index, item] of items.entries()) {
		const name = names[index]!;
		const label = truncateToWidth(name, width, "…");
		const type = item.type === "http" ? "HTTP " : "stdio";
		const state = item.connected ? "已连接  " : "连接失败";
		lines.push(`${padColumn(label, width)}  ${type}  ${state}  ${item.tools}`);
		if (label !== name) lines.push(`  ${name}`);
		for (const problem of item.problems) lines.push(`  ${singleLine(problem)}`);
	}
	return lines;
}
