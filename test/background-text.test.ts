// 后台命令（阶段文档 B-7 的 6.1–6.3）不碰后端的部分：用时、命令、输出的最后一段、送回的消息、包装脚本、文件放在哪，
// 参数对应前台还是后台、时限多少，以及 bash 改装后的参数、说明和前台超时的出错说明。
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { createBashTool } from "@earendil-works/pi-durable/tools";
import { afterAll, describe, expect, it } from "vitest";
import {
	BACKGROUND_LIMIT,
	bashPlan,
	bashWrap,
	MAX_TIMEOUT,
	SUBAGENT_NO_BACKGROUND,
} from "../src/server/background/bash.ts";
import {
	backgroundDir,
	backgroundFiles,
	backgroundTask,
	commandLine,
	outputTail,
	reportText,
	shellQuote,
	stopCommand,
	TAIL_LIMIT,
	wrapperScript,
} from "../src/server/background/command.ts";
import { openExecution } from "../src/server/execution-env.ts";
import { withoutHeaderLine } from "../src/server/header-line.ts";
import { durationText } from "../src/shared/time-parts.ts";

const SHANGHAI = "Asia/Shanghai";
/** 2026-12-12 14:05（上海时间）。 */
const T = Date.parse("2026-12-12T14:05:00+08:00");
const task = backgroundTask(SHANGHAI);

describe("写法", () => {
	it("用时：为零的单位不写，满 1 小时不写秒；不到 1 秒写不到 1 秒", () => {
		expect(durationText(0)).toBe("不到 1 秒");
		expect(durationText(999)).toBe("不到 1 秒");
		expect(durationText(45_000)).toBe("45 秒");
		expect(durationText(750_000)).toBe("12 分 30 秒");
		expect(durationText(600_000)).toBe("10 分");
		expect(durationText(3_600_000)).toBe("1 小时");
		expect(durationText(3_661_000)).toBe("1 小时 1 分");
		expect(durationText(7_500_000)).toBe("2 小时 5 分");
	});

	it("命令合成一行，超过 200 个字只写前 200 个（按码点数），加…", () => {
		expect(commandLine("  python train.py \\\n  --epochs 50\n")).toBe("python train.py \\ --epochs 50");
		const long = "😀".repeat(201);
		expect(commandLine(long)).toBe(`${"😀".repeat(200)}…`);
		expect(commandLine("😀".repeat(200))).toBe("😀".repeat(200));
	});

	it("输出的最后一段：去掉控制序列和控制字符，回车当换行，只留最后 2000 个字；没有输出写（没有输出）", () => {
		expect(outputTail("\x1b[31mred\x1b[0m\r\nline2\rline3\x07\n")).toBe("red\nline2\nline3");
		expect(outputTail("")).toBe("（没有输出）");
		expect(outputTail(" \n\t\n")).toBe("（没有输出）");
		const tail = outputTail(`${"a".repeat(10)}${"😀".repeat(TAIL_LIMIT)}`);
		// 写死 2000，不用常量自己比自己。
		expect([...tail]).toHaveLength(2000);
		expect(TAIL_LIMIT).toBe(2000);
		expect(tail.startsWith("😀")).toBe(true);
	});

	it("送回的四种消息：跑完了（重启前跑完的不写用时）、超时被结束了、被打断了（写起于几点）、没能跑起来", () => {
		const input = { command: "python train.py --epochs 50", timeoutSeconds: 1800, createdAt: T };
		const log = "/tmp/tga-bg/b5300.log";
		expect(
			reportText(5300, input, { kind: "finished", exitCode: 0, endedAt: T + 750_000 }, log, "done", SHANGHAI),
		).toBe(
			"［后台命令 b5300 跑完了，退出码 0，用了 12 分 30 秒］\n命令：python train.py --epochs 50\n完整输出在 /tmp/tga-bg/b5300.log，最后一段：\ndone",
		);
		expect(reportText(5300, input, { kind: "finished", exitCode: 1 }, log, "（没有输出）", SHANGHAI)).toBe(
			"［后台命令 b5300 跑完了，退出码 1］\n命令：python train.py --epochs 50\n完整输出在 /tmp/tga-bg/b5300.log，最后一段：\n（没有输出）",
		);
		expect(reportText(5300, input, { kind: "timeout" }, log, "epoch 3", SHANGHAI)).toBe(
			"［后台命令 b5300 超时被结束了：跑满了 30 分，可能已经跑了一部分］\n命令：python train.py --epochs 50\n已有的输出在 /tmp/tga-bg/b5300.log，最后一段：\nepoch 3",
		);
		expect(reportText(5300, input, { kind: "interrupted" }, log, "已抓取 812/2000 页", SHANGHAI)).toBe(
			"［后台命令 b5300 没跑完：后端重启时被结束了，可能已经跑了一部分］\n命令：python train.py --epochs 50（起于 2026-12-12 周六 14:05）\n已有的输出在 /tmp/tga-bg/b5300.log，最后一段：\n已抓取 812/2000 页",
		);
		expect(
			reportText(5300, input, { kind: "failed", reason: "执行环境不可用：\n容器没启动］" }, log, "", SHANGHAI),
		).toBe("［后台命令 b5300 没能跑起来：执行环境不可用： 容器没启动]］\n命令：python train.py --epochs 50");
	});

	it("自动附上找笔记前去掉后台命令消息的开头那行", () => {
		const text = reportText(
			5300,
			{ command: "make", timeoutSeconds: 60, createdAt: T },
			{ kind: "timeout" },
			"/tmp/tga-bg/b5300.log",
			"out",
			SHANGHAI,
		);
		expect(withoutHeaderLine(text)).toBe("命令：make\n已有的输出在 /tmp/tga-bg/b5300.log，最后一段：\nout");
		expect(withoutHeaderLine("［后台命令 b5300 跑完了\n内容")).toBe("［后台命令 b5300 跑完了\n内容");
	});
});

describe("文件和包装脚本", () => {
	it("容器里放在 /tmp/tga-bg；本机模式放在系统临时文件夹里按数据目录区分的文件夹", () => {
		expect(backgroundDir({ kind: "sandbox" })).toBe("/tmp/tga-bg");
		const a = backgroundDir({ kind: "local", platform: "linux", dataDir: "/home/dev/.tgagent/server" });
		const b = backgroundDir({ kind: "local", platform: "linux", dataDir: "/home/dev/other" });
		expect(a).toMatch(/tga-bg-[0-9a-f]{8}$/u);
		expect(a.startsWith(join(tmpdir(), "tga-bg-"))).toBe(true);
		expect(a).not.toBe(b);
		expect(backgroundDir({ kind: "local", platform: "linux", dataDir: "/home/dev/.tgagent/server" })).toBe(a);
	});

	it("四个文件按编号起名；停止命令结束整个进程组；包装脚本删 7 天前的文件、记进程号、输出进日志、写退出码", () => {
		const files = backgroundFiles("/tmp/tga-bg", 5300);
		expect(files).toEqual({
			script: "/tmp/tga-bg/b5300.sh",
			log: "/tmp/tga-bg/b5300.log",
			pid: "/tmp/tga-bg/b5300.pid",
			exit: "/tmp/tga-bg/b5300.exit",
		});
		expect(stopCommand(files)).toBe("kill -- -$(cat /tmp/tga-bg/b5300.pid)");
		expect(wrapperScript("/tmp/tga-bg", files).split("\n")).toEqual([
			"find /tmp/tga-bg -maxdepth 1 -type f -mmin +10080 -delete 2>/dev/null",
			"echo $$ > /tmp/tga-bg/b5300.pid",
			"bash /tmp/tga-bg/b5300.sh > /tmp/tga-bg/b5300.log 2>&1",
			"code=$?",
			"echo $code > /tmp/tga-bg/b5300.exit",
			"exit $code",
		]);
	});

	it("路径带空格或 shell 的特殊字符时用单引号包起来，里面的单引号另外转义；只有安全字符时原样写", () => {
		expect(shellQuote("/tmp/tga-bg/b5300.pid")).toBe("/tmp/tga-bg/b5300.pid");
		expect(shellQuote("/tmp/my dir/b5300.pid")).toBe("'/tmp/my dir/b5300.pid'");
		expect(shellQuote("/tmp/it's;$(x)/a")).toBe(`'/tmp/it'"'"'s;$(x)/a'`);
		expect(shellQuote("/tmp/缓存/a")).toBe("'/tmp/缓存/a'");
		const files = backgroundFiles("/tmp/my dir/tga-bg-1a2b3c4d", 5300);
		expect(stopCommand(files)).toBe("kill -- -$(cat '/tmp/my dir/tga-bg-1a2b3c4d/b5300.pid')");
		expect(wrapperScript("/tmp/my dir/tga-bg-1a2b3c4d", files).split("\n")).toEqual([
			"find '/tmp/my dir/tga-bg-1a2b3c4d' -maxdepth 1 -type f -mmin +10080 -delete 2>/dev/null",
			"echo $$ > '/tmp/my dir/tga-bg-1a2b3c4d/b5300.pid'",
			"bash '/tmp/my dir/tga-bg-1a2b3c4d/b5300.sh' > '/tmp/my dir/tga-bg-1a2b3c4d/b5300.log' 2>&1",
			"code=$?",
			"echo $code > '/tmp/my dir/tga-bg-1a2b3c4d/b5300.exit'",
			"exit $code",
		]);
	});
});

describe("前台还是后台", () => {
	it("不支持后台命令时照旧：没给超时按 120 秒，超过 600 秒按 600 秒，run_in_background 不起作用", () => {
		expect(bashPlan({}, false)).toEqual({ kind: "foreground", timeout: 120 });
		expect(bashPlan({ timeout: 30 }, false)).toEqual({ kind: "foreground", timeout: 30 });
		expect(bashPlan({ timeout: 900 }, false)).toEqual({ kind: "foreground", timeout: 600 });
		expect(bashPlan({ run_in_background: true }, false)).toEqual({ kind: "foreground", timeout: 120 });
	});

	it("支持时：设了 run_in_background，或者没设但超时超过 600 秒，按后台跑，默认 1800 秒、最多 7200 秒", () => {
		expect(bashPlan({ run_in_background: true }, true)).toEqual({ kind: "background", timeoutSeconds: 1800 });
		expect(bashPlan({ run_in_background: true, timeout: 60 }, true)).toEqual({
			kind: "background",
			timeoutSeconds: 60,
		});
		expect(bashPlan({ run_in_background: true, timeout: 9000 }, true)).toEqual({
			kind: "background",
			timeoutSeconds: 7200,
		});
		expect(bashPlan({ timeout: MAX_TIMEOUT + 1 }, true)).toEqual({ kind: "background", timeoutSeconds: 601 });
		expect(bashPlan({ timeout: MAX_TIMEOUT }, true)).toEqual({ kind: "foreground", timeout: 600 });
		expect(bashPlan({ run_in_background: false, timeout: 900 }, true)).toEqual({ kind: "foreground", timeout: 600 });
		expect(bashPlan({}, true)).toEqual({ kind: "foreground", timeout: 120 });
		expect(() => bashPlan({ run_in_background: true, timeout: -1 }, true)).toThrow("timeout 要是正数（秒）");
		expect(() => bashPlan({ run_in_background: true, timeout: Number.NaN }, true)).toThrow("timeout 要是正数");
	});
});

describe("bash 的改装", () => {
	/** 主对话里的调用：改装只看 api.env，没有执行环境就不是子对话。 */
	const MAIN_API = { env: undefined } as never;
	/** 子对话里的调用：执行环境带着主对话的工作文件夹（只新建对象，不启动守护进程）。 */
	const execution = openExecution({ dataDir: join(tmpdir(), "tga-bash-wrap-test"), log: () => {} });
	const SUBAGENT_API = { env: execution.env({ conversationId: 5400 as never, parent: 12 as never }) } as never;
	afterAll(() => execution.close());

	/** 用一个只记下参数、可以让它抛错的 bash 代替 pi 的 bash。 */
	function recorded(options: { background: boolean; fail?: Error }) {
		const calls: unknown[] = [];
		const recorder: ToolRegistration = {
			...createBashTool(),
			execute: async (args) => {
				calls.push(args);
				if (options.fail !== undefined) throw options.fail;
				return { output: [] };
			},
		};
		const wrap = bashWrap({ background: options.background, task });
		if (!("tool" in wrap)) throw new Error("bashWrap 不是工具的改装");
		return { bash: wrap.wrap(recorder), calls };
	}

	it("不支持后台命令时：没有 run_in_background，说明不提后台；支持时：多这个参数，说明讲清后台怎么用", () => {
		const plain = recorded({ background: false }).bash;
		expect(JSON.stringify(plain.parameters)).not.toContain("run_in_background");
		expect(plain.description).toContain("time out after 120 seconds by default and 600 seconds at most");
		expect(plain.description).not.toContain("background");
		expect(plain.executionMode).toBe("sequential");
		const linux = recorded({ background: true }).bash;
		expect(JSON.stringify(linux.parameters)).toContain("run_in_background");
		expect(linux.description).toContain("set run_in_background to true");
		expect(linux.description).toContain("［后台命令 b5300 跑完了，退出码 0，用了 12 分 30 秒］");
		expect(linux.description).toContain("Do not poll or sleep");
		expect(linux.description).toContain(`At most ${BACKGROUND_LIMIT} background commands`);
		expect(linux.description).toContain("Do not append & to the command.");
		expect(linux.description).toContain("Subagents cannot run background commands.");
		expect(linux.description).not.toContain("Optionally provide a timeout");
	});

	it("前台交给 pi 的 bash 的参数：补上超时，去掉 run_in_background", async () => {
		const { bash, calls } = recorded({ background: true });
		await bash.execute({ command: "ls", run_in_background: false }, MAIN_API, BACKGROUND_CONTEXT);
		await bash.execute({ command: "ls", timeout: 30 }, MAIN_API, BACKGROUND_CONTEXT);
		expect(calls).toEqual([
			{ command: "ls", timeout: 120 },
			{ command: "ls", timeout: 30 },
		]);
	});

	it("前台超时：支持后台命令时出错说明多一句用 run_in_background 重新跑；不支持时原样；别的错误原样", async () => {
		const timeout = new Error("Command timed out after 600 seconds");
		await expect(
			recorded({ background: true, fail: timeout }).bash.execute({ command: "x" }, MAIN_API, BACKGROUND_CONTEXT),
		).rejects.toThrow("Command timed out after 600 seconds（要跑更久的，设 run_in_background 重新跑）");
		await expect(
			recorded({ background: false, fail: timeout }).bash.execute({ command: "x" }, MAIN_API, BACKGROUND_CONTEXT),
		).rejects.toThrow(/^Command timed out after 600 seconds$/u);
		await expect(
			recorded({ background: true, fail: new Error("Command aborted") }).bash.execute(
				{ command: "x" },
				MAIN_API,
				BACKGROUND_CONTEXT,
			),
		).rejects.toThrow(/^Command aborted$/u);
	});

	it("子对话里没有后台：设 run_in_background 出错；超时超过 600 秒按 600 秒在前台跑；前台超时不提 run_in_background", async () => {
		const { bash, calls } = recorded({ background: true });
		await expect(
			bash.execute({ command: "x", run_in_background: true }, SUBAGENT_API, BACKGROUND_CONTEXT),
		).rejects.toThrow(SUBAGENT_NO_BACKGROUND);
		expect(SUBAGENT_NO_BACKGROUND).toBe("子 agent 不能起后台命令，命令最多跑 10 分钟");
		await bash.execute({ command: "train", timeout: 3600 }, SUBAGENT_API, BACKGROUND_CONTEXT);
		await bash.execute({ command: "ls", run_in_background: false }, SUBAGENT_API, BACKGROUND_CONTEXT);
		expect(calls).toEqual([
			{ command: "train", timeout: MAX_TIMEOUT },
			{ command: "ls", timeout: 120 },
		]);
		const timeout = new Error("Command timed out after 600 seconds");
		await expect(
			recorded({ background: true, fail: timeout }).bash.execute({ command: "x" }, SUBAGENT_API, BACKGROUND_CONTEXT),
		).rejects.toThrow(/^Command timed out after 600 seconds$/u);
	});
});
