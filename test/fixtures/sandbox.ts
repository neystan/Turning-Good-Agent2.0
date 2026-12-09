// 测试用：用 deploy/sandbox/create.sh 建一个 Podman 容器并启动，供容器模式的测试用。只在 Linux 上用。
// 要先构建好镜像（podman build -t tga-sandbox deploy/sandbox）；没有 Podman 或没有镜像时创建失败，测试跟着失败。
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const CREATE = fileURLToPath(new URL("../../deploy/sandbox/create.sh", import.meta.url));

export type Sandbox = {
	/** 容器名，交给后端的 sandbox 选项。 */
	readonly name: string;
	/** 挂成容器里 /workspace 的临时目录。容器里的 root 对应运行测试的账户，所以里面的文件测试进程读得到、删得掉。 */
	readonly workspace: string;
	/** 启动容器；已经在运行时什么都不做。 */
	start(): Promise<void>;
	/** 立即停掉容器。 */
	stop(): Promise<void>;
	/** 清空工作文件夹。 */
	clear(): Promise<void>;
	/** 删掉容器和工作文件夹。 */
	remove(): Promise<void>;
};

/** 建一个名字随机的容器并启动，工作文件夹指向一个新的临时目录。用完要调 remove()。 */
export async function createSandbox(): Promise<Sandbox> {
	const name = `tga-test-${randomBytes(4).toString("hex")}`;
	const workspace = await mkdtemp(join(tmpdir(), "tga-sandbox-"));
	const podman = async (...args: string[]) => {
		await run("podman", args);
	};
	await run("bash", [CREATE, name, workspace]);
	await podman("start", name);
	return {
		name,
		workspace,
		start: () => podman("start", name),
		stop: () => podman("stop", "--time", "0", name),
		clear: async () => {
			for (const entry of await readdir(workspace)) {
				await rm(join(workspace, entry), { recursive: true, force: true });
			}
		},
		remove: async () => {
			await podman("rm", "--force", "--time", "0", name);
			await rm(workspace, { recursive: true, force: true });
		},
	};
}
