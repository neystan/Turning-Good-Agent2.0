import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

/** 在子进程里运行 tga 入口，返回退出码和两路输出。 */
function runTga(...args: string[]) {
	const result = spawnSync(process.execPath, [MAIN, ...args], { encoding: "utf8" });
	return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("tga 入口", () => {
	it("没有子命令时显示帮助，退出码为 0", () => {
		const { status, stdout, stderr } = runTga();
		expect(status).toBe(0);
		expect(stdout).toContain("用法：tga <命令>");
		expect(stdout).toContain("serve");
		expect(stdout).toContain("cli");
		expect(stderr).toBe("");
	});

	it("--help 和 -h 显示同样的帮助", () => {
		const help = runTga().stdout;
		for (const flag of ["--help", "-h"]) {
			const { status, stdout } = runTga(flag);
			expect(status).toBe(0);
			expect(stdout).toBe(help);
		}
	});

	it("不认识的子命令：提示并显示帮助，退出码为 1", () => {
		const { status, stdout, stderr } = runTga("unknown");
		expect(status).toBe(1);
		expect(stdout).toBe("");
		expect(stderr).toContain("不认识的命令：unknown");
		expect(stderr).toContain("用法：tga <命令>");
	});

	it("serve 和 cli 还没有实现，退出码为 1", () => {
		for (const command of ["serve", "cli"]) {
			const { status, stderr } = runTga(command);
			expect(status).toBe(1);
			expect(stderr).toContain(`tga ${command} 还没有实现`);
		}
	});
});
