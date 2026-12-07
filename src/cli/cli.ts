// tga cli：读配置，打开连接和界面；按 Ctrl+C 退出，后端不受影响。
import { homedir } from "node:os";
import { join } from "node:path";
import { inspect, parseArgs } from "node:util";
import { ProcessTerminal } from "@earendil-works/pi-tui";
import { ConfigError, loadCliConfig, type ReadyConfig, saveCurrentConversation } from "./config.ts";
import { openConnection } from "./connection.ts";
import { type App, startApp } from "./ui/app.ts";

const CLI_HELP = `用法：tga cli [选项]

打开命令行客户端，连接 ~/.tgagent/cli/config.json 里配置的后端。
第一次打开时用默认值创建这个文件，并从本机后端的 ~/.tgagent/server/token 复制访问令牌。

按键：
  回车     发送
  Ctrl+J   换行（终端支持的话，Shift+回车也可以）
  ↑ ↓      输入框为空时，翻看发过的消息和命令
  Esc      中止正在进行的回答；命令菜单、对话列表、模型列表或添加框打开时，只关闭它们
  Ctrl+C   退出（后端不受影响，没答完的回答照常答完）

命令（在输入框开头打 / 会弹出命令菜单）：
  /new             新建对话，沿用当前对话的模型，建好后切过去
  /list            列出对话，↑ ↓ 选，回车切换过去
  /switch [编号]   切换到这个编号的对话，比如 /switch 41；不带编号时同 /list
  切走的对话在后端照常进行。tga cli 记下当前对话，下次打开回到它。
  /model           列出模型，↑ ↓ 选，回车换成它
  /model 厂商/模型 换成这个模型，比如 /model deepseek/deepseek-flash
  /model add       添加厂商或更换密钥：依次填接口地址、密钥，自定义厂商还要填模型 ID
  换模型只影响当前对话。手工改了 models.json 以后，用一次 /model 才生效。

选项：
  -h, --help   显示这段帮助
`;

/** tga cli 命令：解析参数，读配置，打开界面。返回进程的退出码；在界面里按 Ctrl+C 退出时直接结束进程。 */
export async function cliCommand(args: readonly string[]): Promise<number> {
	let values: { help?: boolean };
	try {
		({ values } = parseArgs({ args: [...args], options: { help: { type: "boolean", short: "h" } } }));
	} catch (error) {
		process.stderr.write(`参数有误：${(error as Error).message}\n\n${CLI_HELP}`);
		return 1;
	}
	if (values.help) {
		process.stdout.write(CLI_HELP);
		return 0;
	}

	// CLI 的数据目录固定是 ~/.tgagent/cli/；令牌从本机后端的默认数据目录复制。
	const home = join(homedir(), ".tgagent");
	const cliDir = join(home, "cli");
	let config: ReadyConfig;
	try {
		config = await loadCliConfig(cliDir, join(home, "server", "token"));
	} catch (error) {
		// 配置问题只打印说明；其他异常是程序错误，打印调用栈。
		process.stderr.write(`${error instanceof ConfigError ? error.message : inspect(error)}\n`);
		return 1;
	}
	if (!process.stdin.isTTY || !process.stdout.isTTY) {
		process.stderr.write("tga cli 需要在终端里运行。\n");
		return 1;
	}
	return runUi(cliDir, config);
}

/** 打开连接和界面，等用户按 Ctrl+C；然后恢复终端、关闭连接，直接结束进程。当前对话换了就写回 config.json。 */
async function runUi(cliDir: string, config: ReadyConfig): Promise<never> {
	let app: App | undefined;
	const connection = openConnection({
		url: config.server,
		token: config.token,
		conversationId: config.currentConversation,
		// 连接不会在 openConnection 返回之前调用 onChange，所以这时 app 一定已经建好。
		onChange: (state) => app?.update(state),
		onConversationChange: (conversationId) => saveCurrentConversation(cliDir, config, conversationId),
	});
	app = startApp(new ProcessTerminal(), connection);
	await app.quit;
	await app.stop();
	await connection.close();
	// 和 pi-coding-agent 一样直接结束进程，不让终端或连接残留的句柄把进程挂住。
	process.exit(0);
}
