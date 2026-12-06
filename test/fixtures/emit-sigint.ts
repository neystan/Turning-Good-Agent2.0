// 测试用：用 node --import 预先加载到子进程里。标准输入每收到一行 SIGINT，就让进程触发一次 SIGINT 事件。
// Windows 上 Node 给子进程发 SIGINT 等于强行结束它，测试用这个办法模拟按 Ctrl+C。
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
	for (const line of chunk.split("\n")) {
		if (line.trim() === "SIGINT") process.emit("SIGINT", "SIGINT");
	}
});
// 标准输入不让进程保持运行，进程能不能自己退出只取决于后端。
process.stdin.unref();
