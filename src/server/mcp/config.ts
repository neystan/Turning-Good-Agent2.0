// mcp.json 只由开发者编辑。整份校验后才连接，避免把写错的白名单当成全部放行。
import { join } from "node:path";
import { arr, compile, lit, map, obj, opt, type Static, str, union } from "@earendil-works/pi-schema";
import { type Checked, readJson } from "../config-json.ts";

const enabledTools = opt(arr(str({ minLength: 1 })));
const HttpServer = obj({
	type: lit("http"),
	url: str({ minLength: 1 }),
	headers: opt(map(str())),
	enabledTools,
});
const StdioServer = obj({
	type: opt(lit("stdio")),
	command: str({ minLength: 1 }),
	args: opt(arr(str())),
	env: opt(map(str())),
	enabledTools,
});
export type StdioConfig = Static<typeof StdioServer>;
const Server = union([HttpServer, StdioServer]);
export type McpConfig = Static<typeof Server>;
const validator = compile(obj({ mcpServers: map(Server) }));

/** 配置可省略。错误只报字段位置，不回显 URL、请求头、启动参数、环境变量或 JSON 原文。 */
export async function readMcpConfig(dataDir: string): Promise<Checked<Record<string, McpConfig>>> {
	const json = await readJson(join(dataDir, "mcp.json"), { mcpServers: {} });
	if (!json.ok) return json;
	const value = json.value;
	if (!validator.check(value)) {
		const problems = validator.errors(value).map(({ path, keyword }) => {
			const field = path
				.split("/")
				.slice(0, 4)
				.join("/")
				.replace(/[\p{Cc}\p{Cf}]/gu, "");
			const reason = keyword === "additionalProperties" ? "不认识的字段" : "缺少字段或格式不对";
			return `${field || "/"}：${reason}`;
		});
		return { ok: false, problems };
	}
	const problems: string[] = [];
	for (const [name, config] of Object.entries(value.mcpServers)) {
		if (!name.trim() || /[\p{Cc}\p{Cf}]/u.test(name)) {
			problems.push("mcpServers：服务名不能为空或包含控制字符");
			continue;
		}
		if ("command" in config) {
			if (!config.command.trim() || config.command.includes("\0")) {
				problems.push(`${name}/command：程序名不能为空或包含空字符`);
			}
			if (config.args?.some((arg) => arg.includes("\0"))) problems.push(`${name}/args：参数不能包含空字符`);
			for (const [key, value] of Object.entries(config.env ?? {})) {
				if (!key || /[=\0]/.test(key) || value.includes("\0")) {
					problems.push(`${name}/env：环境变量名或值不合法`);
					break;
				}
			}
			continue;
		}
		const url = URL.parse(config.url);
		if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) {
			problems.push(`${name}/url：需要不含账号密码的 HTTP 或 HTTPS 地址`);
		}
		try {
			new Headers(config.headers);
		} catch {
			problems.push(`${name}/headers：请求头格式不对`);
		}
	}
	return problems.length ? { ok: false, problems } : { ok: true, value: value.mcpServers };
}
