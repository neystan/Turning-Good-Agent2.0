#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// tga 命令的入口。第一行的参数用来关掉 node:sqlite 的实验性警告。

const HELP = `用法：tga <命令>

命令：
  serve   启动后端
  cli     打开命令行客户端

选项：
  -h, --help   显示这段帮助
`;

/**
 * 按命令行参数分发到子命令，返回进程的退出码。子命令的模块按需加载，tga --help 不会加载后端的依赖；
 * tga serve 也是先解析参数、再加载后端（serve-command.ts）。
 */
async function main(args: readonly string[]): Promise<number> {
	const [command, ...rest] = args;
	if (command === undefined || command === "--help" || command === "-h") {
		process.stdout.write(HELP);
		return 0;
	}
	if (command === "serve") {
		const { serveCommand } = await import("./server/serve-command.ts");
		return serveCommand(rest);
	}
	if (command === "cli") {
		const { cliCommand } = await import("./cli/cli.ts");
		return cliCommand(rest);
	}
	process.stderr.write(`不认识的命令：${command}\n\n${HELP}`);
	return 1;
}

process.exitCode = await main(process.argv.slice(2));
