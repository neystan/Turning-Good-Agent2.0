// CLI 的配置文件：后端地址、访问令牌、当前对话。默认是 ~/.tgagent/cli/config.json，tga cli --config 可以换一个。
// 文件不存在时用默认值创建；令牌要开发者自己填。报错只说位置和原因，永远不带字段的值。
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { compile, int, obj, opt, type Static, str, type ValidationError } from "@earendil-works/pi-schema";
import { writeAtomically } from "../shared/atomic-write.ts";

const ConfigSchema = obj({
	server: str({ minLength: 1, pattern: "^wss?://" }),
	token: opt(str({ minLength: 1 })),
	currentConversation: int({ minimum: 1 }),
});
const configValidator = compile(ConfigSchema);

/** 配置文件的内容。 */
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

/** 令牌文件在哪里：没有令牌的说明和正确写法里都用到。 */
const TOKEN_LOCATION = "本机的后端在 ~/.tgagent/server/token，服务器上的见 deploy/README.md。";

/** 每条配置文件报错后面都附上的正确写法。 */
const FORMAT_HELP = `正确的写法：
{
  "server": "ws://127.0.0.1:7420",
  "token": "……",
  "currentConversation": 1
}
token 是后端数据目录里 token 文件的内容：${TOKEN_LOCATION}也可以删掉这个文件，下次打开 tga cli 时用默认值重新创建。`;

/** 预料之中的配置问题：message 是给开发者看的完整说明，不含令牌。 */
export class ConfigError extends Error {
	name = "ConfigError";
}

/**
 * 读取 CLI 的配置文件 path。文件不存在时用默认值创建（上层目录一起建）。配置里没有令牌时报错，说明去哪里找：
 * 不再从本机后端的令牌文件复制，因为经 SSH 隧道连服务器时地址也是 127.0.0.1，分不清连的是本机还是服务器。
 */
export async function loadCliConfig(path: string): Promise<ReadyConfig> {
	let config = await readConfig(path);
	if (config === undefined) {
		await mkdir(dirname(path), { recursive: true });
		await writeConfig(path, DEFAULT_CONFIG);
		config = DEFAULT_CONFIG;
	}
	if (config.token === undefined) {
		throw new ConfigError(
			`${path} 里没有 token。\n把后端数据目录里 token 文件的内容填进去，再打开 tga cli：${TOKEN_LOCATION}`,
		);
	}
	return { ...config, token: config.token };
}

/**
 * 把当前对话写回配置文件：先重新读一次文件，只换掉 currentConversation，其他字段用文件里现在的，
 * 所以 CLI 开着时手工改的 server、token 不会被改回去。文件不见了、读不了或写错了时不写，抛出一句简短的原因。
 */
export async function saveCurrentConversation(path: string, conversationId: number): Promise<void> {
	let config: CliConfig | undefined;
	try {
		config = await readConfig(path);
	} catch (error) {
		if (error instanceof ConfigError) throw new Error(`${path} 有问题`);
		throw error;
	}
	if (config === undefined) throw new Error(`找不到 ${path}`);
	await writeConfig(path, { ...config, currentConversation: conversationId });
}

/** 排队写回当前对话的写入器：save() 一次写完再写下一次，文件里最后留下的是最新的当前对话。 */
export type ConversationSaver = {
	/** 写回 conversationId，写完时完成；失败时抛出原因（见 saveCurrentConversation）。 */
	save(conversationId: number): Promise<void>;
	/** 等排着的写回都结束，成功或失败都算。退出前调用，免得写到一半就结束进程。 */
	idle(): Promise<void>;
};

/** 为配置文件 path 建一个排队写回的写入器。 */
export function conversationSaver(path: string): ConversationSaver {
	let queue: Promise<void> = Promise.resolve();
	return {
		save(conversationId) {
			const run = queue.then(() => saveCurrentConversation(path, conversationId));
			queue = run.catch(() => {});
			return run;
		},
		idle: () => queue,
	};
}

/**
 * 读取并校验配置文件；文件不存在时返回 undefined。其他原因读不了（比如路径是个文件夹）也是配置问题，
 * 和 models.json 一样只给错误代号：--config 的路径是开发者自己给的，写错了不该打印调用栈。
 */
async function readConfig(path: string): Promise<CliConfig | undefined> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return undefined;
		throw configError(path, [`读不了这个文件（${code ?? "原因不明"}）`]);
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

/** 写入配置：经同一目录的临时文件改名替换（writeAtomically），写到一半被打断时原文件仍然完整，写完的文件是 0o600。 */
async function writeConfig(path: string, config: CliConfig): Promise<void> {
	await writeAtomically(path, `${JSON.stringify(config, null, 2)}\n`);
}

/** 把一条校验错误写成"字段位置：原因"。不带字段的值。 */
function describe(error: ValidationError): string {
	return `${error.path}：${REASONS[error.keyword] ?? "不符合要求"}`;
}

/** 把文件路径、问题列表和正确写法拼成一个配置错误。 */
function configError(path: string, problems: readonly string[]): ConfigError {
	const lines = problems.map((problem) => `  ${problem}`).join("\n");
	return new ConfigError(`配置文件有问题：${path}\n${lines}\n\n${FORMAT_HELP}`);
}
