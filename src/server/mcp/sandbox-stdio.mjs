// 由后端用 podman exec 在容器内运行。只结束宿主机上的 podman，不会结束容器内忽略输入关闭的服务。
// 读取启动消息后按原样转发字节。程序的标准输出和标准错误直接接到各自的管道。
import { spawn } from "node:child_process";

const chunks = [];

/** 收齐第一行才能启动。initialize 可能和第一行一起到达，不能丢掉后面的字节。 */
function start(chunk) {
	const end = chunk.indexOf(10);
	if (end < 0) {
		chunks.push(chunk);
		return;
	}
	process.stdin.pause();
	process.stdin.off("data", start);
	chunks.push(chunk.subarray(0, end));
	const { method, params } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	chunks.length = 0;
	if (method !== "tga/start") process.exit(1);
	const child = spawn(params.command, params.args ?? [], {
		env: { ...process.env, ...params.env },
		stdio: ["pipe", "inherit", "inherit"],
		detached: true,
	});

	/** 只清理本次启动的进程组，包括通过 npx 等启动器派生的服务。 */
	function stop(signal) {
		if (child.pid === undefined) return;
		try {
			process.kill(-child.pid, signal);
		} catch (error) {
			if (error.code !== "ESRCH") throw error;
		}
	}

	child.on("error", () => process.exit(1));
	child.once("exit", (code) => {
		stop("SIGKILL");
		process.exit(code ?? 1);
	});
	child.stdin.on("error", () => stop("SIGKILL"));
	process.stdin.once("error", () => stop("SIGKILL"));
	// pi-mcp 关闭输入 500 毫秒后会结束宿主机上的 podman。在此之前先给服务正常退出的机会。
	process.stdin.once("end", () => {
		setTimeout(() => stop("SIGTERM"), 200);
		setTimeout(() => stop("SIGKILL"), 400);
	});
	if (chunk.length > end + 1) child.stdin.write(chunk.subarray(end + 1));
	process.stdin.pipe(child.stdin);
}

process.stdin.on("data", start);
