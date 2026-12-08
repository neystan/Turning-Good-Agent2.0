// 测试用：子进程用 node --import 预先加载这个文件。之后每加载一个模块，就往标准错误写一行"加载 <模块地址>"，
// 用来检查一个命令有没有加载不该加载的模块（比如 tga serve --help 不该加载后端）。
import { registerHooks } from "node:module";

registerHooks({
	load(url, context, nextLoad) {
		process.stderr.write(`加载 ${url}\n`);
		return nextLoad(url, context);
	},
});
