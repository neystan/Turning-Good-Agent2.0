// CLI 的配置 config.json：后端地址、访问令牌、当前对话。
// 文件不存在时用默认值创建；没有令牌时从本机后端的令牌文件复制。报错只说位置和原因，永远不带字段的值。
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { compile, int, obj, opt, type Static, str, type ValidationError } from "@earendil-works/pi-schema";

const ConfigSchema = obj({
	server: str({ minLength: 1, pattern: "^wss?://" }),
	token: opt(str({ minLength: 1 })),
	currentConversation: int({ minimum: 1 }),
});
const configValidator = compile(ConfigSchema);

/** config.json 的内容。 */
export type CliConfig = Static<typeof ConfigSchema>;

/** 可以直接用来连接的配置：令牌一定有。 */
export type ReadyConfig = CliConfig & { token: string };

const DEFAULT_CONFIG: CliConfig = { server: "ws://127.0.0.1:7420", currentConversation: 1 };

/** pi-schema 报错的 keyword 对应的中文原因。 */
const REASONS: Readonly<Record<string, string>> = {
	required: "缺少这个字段",
	additionalProperties: "不认识的字段",
	type: "类型不对",
	minimum: "必须是正整数",
	minLength: "不能为空",
	pattern: "必须以 ws:// 或 wss:// 开头",
};

/** 每条 config.json 报错后面都附上的正确写法。 */
const FORMAT_HELP = `正确的写法：
{
  "server": "ws://127.0.0.1:7420",
  "token": "……",
  "currentConversation": 1
}
token 可以省略，省略时从本机后端的令牌文件复制。也可以删掉这个文件，下次打开 tga cli 时用默认值重新创建。`;

/** 预料之中的配置问题：message 是给开发者看的完整说明，不含令牌。 */
export class ConfigError extends Error {
	name = "ConfigError";
}

/**
 * 读取 CLI 的配置。cliDir 下的 config.json 不存在时用默认值创建；配置里没有令牌时，从 serverTokenPath
 * （本机后端的令牌文件）复制进来并保存。那个文件也没有时，提示先启动一次 tga serve。
 */
export async function loadCliConfig(cliDir: string, serverTokenPath: string): Promise<ReadyConfig> {
	const path = join(cliDir, "config.json");
	const config = (await readConfig(path)) ?? (await saveConfig(cliDir, DEFAULT_CONFIG));
	if (config.token !== undefined) return { ...config, token: config.token };
	const token = await readServerToken(serverTokenPath);
	if (token === undefined) {
		throw new ConfigError(`没有找到访问令牌（${serverTokenPath}）：先在这台电脑上启动一次 tga serve，再打开 tga cli`);
	}
	await saveConfig(cliDir, { ...config, token });
	return { ...config, token };
}

/**
 * 把当前对话写回 config.json，其他字段用 config 里的（也就是启动时读到的）。
 * 几个 CLI 同时开着时各写各的，文件里留下最后写入的那个。
 */
export async function saveCurrentConversation(
	cliDir: string,
	config: CliConfig,
	conversationId: number,
): Promise<void> {
	await saveConfig(cliDir, { ...config, currentConversation: conversationId });
}

/** 读取并校验 config.json；文件不存在时返回 undefined。 */
async function readConfig(path: string): Promise<CliConfig | undefined> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	let value: unknown;
	try {
		// Windows 上有些编辑器保存的 UTF-8 文件开头带 BOM，JSON.parse 不接受，先去掉。
		value = JSON.parse(text.replace(/^\uFEFF/, ""));
	} catch (error) {
		// 只取报错里的行号和列号：报错原文可能带着出错位置附近的令牌。
		const position = /\(line (\d+) column (\d+)\)/.exec((error as Error).message);
		throw configError(path, [
			position ? `不是合法的 JSON（第 ${position[1]} 行第 ${position[2]} 列附近）` : "不是合法的 JSON",
		]);
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw configError(path, ["文件内容必须是一个 JSON 对象"]);
	}
	if (!configValidator.check(value)) throw configError(path, configValidator.errors(value).map(describe));
	if (!isValidServer(value.server)) throw configError(path, ["/server：不是合法的地址"]);
	return value;
}

/** 后端地址能否用来连接：能解析成地址，并且不带 #（ws 不接受带片段的地址）。开头是否为 ws:// 或 wss:// 已由校验规则检查。 */
function isValidServer(server: string): boolean {
	return URL.canParse(server) && new URL(server).hash === "";
}

/** 读取本机后端的令牌，去掉首尾空白；文件不存在或为空时返回 undefined。 */
async function readServerToken(path: string): Promise<string | undefined> {
	try {
		const token = (await readFile(path, "utf8")).trim();
		return token === "" ? undefined : token;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

/** 保存配置，返回保存的内容。0o600 只在新建文件时生效，Windows 上不起作用，上云后在 Linux 上生效。 */
async function saveConfig(cliDir: string, config: CliConfig): Promise<CliConfig> {
	await mkdir(cliDir, { recursive: true });
	await writeFile(join(cliDir, "config.json"), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
	return config;
}

/** 把一条校验错误写成"字段位置：原因"。不带字段的值。 */
function describe(error: ValidationError): string {
	return `${error.path}：${REASONS[error.keyword] ?? "不符合要求"}`;
}

/** 把文件路径、问题列表和正确写法拼成一个配置错误。 */
function configError(path: string, problems: readonly string[]): ConfigError {
	const lines = problems.map((problem) => `  ${problem}`).join("\n");
	return new ConfigError(`config.json 有问题：${path}\n${lines}\n\n${FORMAT_HELP}`);
}
