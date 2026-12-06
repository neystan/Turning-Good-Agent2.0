// 测试用：在 CLI 和后端之间转发数据的 TCP 代理，用来模拟网络中断、连不上，以及数据只有一个方向能通过。
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { onTestFinished } from "vitest";

export type TcpProxy = {
	readonly port: number;
	/** 到目前为止接受过的连接数，包括一接受就断开的。 */
	readonly connections: number;
	/** 切断现有的所有连接，两端都看到连接突然断开。 */
	drop(): void;
	/** 打开后，新连接一接受就断开，相当于连不上。 */
	refuse(on: boolean): void;
	/** 打开后，CLI 发往后端的数据都被丢掉。只能在随后切断连接之前使用，否则数据流会错位。 */
	blockUpstream(on: boolean): void;
	/** 打开后，后端发往 CLI 的数据都被丢掉。只能在随后切断连接之前使用，否则数据流会错位。 */
	blockDownstream(on: boolean): void;
	/** 打开后，代理不再读后端发来的数据（不丢弃），后端的发送缓冲区会被填满，相当于客户端不读数据。 */
	stallDownstream(on: boolean): void;
};

/** 在本机随机端口上启动代理，把连接转发到本机的 targetPort。测试结束时自动关闭。只能在测试函数里调用。 */
export async function startTcpProxy(targetPort: number): Promise<TcpProxy> {
	const sockets = new Set<Socket>();
	/** 连到后端的那一端，暂停读取用。 */
	const upstreams = new Set<Socket>();
	let connections = 0;
	let refusing = false;
	let upBlocked = false;
	let downBlocked = false;
	let downStalled = false;

	const server = createServer((client) => {
		connections++;
		if (refusing) {
			client.destroy();
			return;
		}
		const upstream = connect(targetPort, "127.0.0.1");
		upstreams.add(upstream);
		upstream.on("close", () => upstreams.delete(upstream));
		if (downStalled) upstream.pause();
		for (const socket of [client, upstream]) {
			sockets.add(socket);
			socket.on("error", () => {});
			// 任何一端断开，另一端也断开。
			socket.on("close", () => {
				sockets.delete(socket);
				client.destroy();
				upstream.destroy();
			});
		}
		client.on("data", (chunk) => {
			if (!upBlocked) upstream.write(chunk);
		});
		upstream.on("data", (chunk) => {
			if (!downBlocked) client.write(chunk);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	onTestFinished(
		() =>
			new Promise<void>((resolve) => {
				for (const socket of sockets) socket.destroy();
				server.close(() => resolve());
			}),
	);

	return {
		port: (server.address() as AddressInfo).port,
		get connections() {
			return connections;
		},
		drop() {
			for (const socket of sockets) socket.destroy();
		},
		refuse(on) {
			refusing = on;
		},
		blockUpstream(on) {
			upBlocked = on;
		},
		blockDownstream(on) {
			downBlocked = on;
		},
		stallDownstream(on) {
			downStalled = on;
			for (const upstream of upstreams) {
				if (on) upstream.pause();
				else upstream.resume();
			}
		},
	};
}
