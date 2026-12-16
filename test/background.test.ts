// 后台命令（阶段文档 B-7 的 6.1–6.3）经过后端的测试：假模型调用 bash，命令真的在本机模式的执行环境里跑。
// 要真起进程、用进程组，只在 Linux 上跑（GitHub Actions、WSL2）；Windows 本机模式不支持后台命令。
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall, type Context as ModelContext } from "@earendil-works/pi-ai";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { backgroundDir, shellQuote } from "../src/server/background/command.ts";
import { killChild, spawnServer } from "./fixtures/child-server.ts";
import { ask, calls, entries, newConversation, results, start, tempDataDir } from "./fixtures/memory-server.ts";
import { connect, createWorker } from "./fixtures/test-client.ts";

const ctx = BACKGROUND_CONTEXT;
const linux = process.platform === "linux";

/** 数据目录对应的后台命令文件夹，测试结束时删掉。 */
function bgDir(dataDir: string): string {
	const dir = backgroundDir({ kind: "local", platform: process.platform, dataDir });
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

/** 对话的工作文件夹。 */
function workspace(dataDir: string, conversationId: number): string {
	return join(dataDir, "workspace", String(conversationId));
}

/** 一个用户消息条目或回答条目的文字。 */
function textOf(entry: { model?: readonly { content?: unknown }[] }): string {
	const content = entry.model?.[0]?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block: { type: string; text?: string }) => (block.type === "text" ? (block.text ?? "") : ""))
		.join("");
}

/** 对话里后端送回的后台命令消息，按顺序。 */
async function reports(conversation: Conversation): Promise<string[]> {
	return (await entries(conversation))
		.filter((entry) => entry.kind === "pi.user")
		.map(textOf)
		.filter((text) => text.startsWith("［后台命令 b"));
}

/** 等到对话里有 count 条后台命令消息。 */
function waitForReports(conversation: Conversation, count = 1, timeout = 20_000): Promise<string[]> {
	return vi.waitFor(
		async () => {
			const found = await reports(conversation);
			expect(found.length).toBeGreaterThanOrEqual(count);
			return found;
		},
		{ timeout, interval: 100 },
	);
}

/** 等到对话空闲，最后一条回答是 text。 */
function waitForAnswer(conversation: Conversation, text: string): Promise<void> {
	return vi.waitFor(
		async () => {
			const answers = (await entries(conversation)).filter((entry) => entry.kind === "pi.assistant").map(textOf);
			expect(answers.at(-1)).toBe(text);
			await conversation.waitForIdle(ctx);
		},
		{ timeout: 20_000, interval: 100 },
	);
}

/** 正则里要原样匹配的文字。 */
function literal(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** 在临时数据目录上启动后端，新建一个对话。 */
async function setup() {
	const dataDir = await tempDataDir();
	const dir = bgDir(dataDir);
	const started = await start(dataDir);
	const conversation = await newConversation(started.server);
	return { ...started, dataDir, dir, conversation };
}

/** 模型看到的最后一个工具结果的文字。 */
function lastToolResult(context: ModelContext): string {
	const message = context.messages.findLast((item) => item.role === "toolResult");
	if (message?.role !== "toolResult") return "";
	return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

describe.runIf(linux)("后台命令：起、跑完、停、超时", () => {
	it("起了马上返回编号、日志路径和停止命令；跑完送回跑完了，对话空着时开始新的一轮；.pid 删掉，.exit 留着；后端没有后台报告", async () => {
		const { faux, conversation, dir, logs } = await setup();
		faux.setResponses([
			calls(["bash", { command: "echo hello; sleep 1; echo world", run_in_background: true }]),
			fauxAssistantMessage("开始了"),
			fauxAssistantMessage("收到了"),
		]);
		await ask(conversation, "在后台跑一条命令");
		const [result] = await results(conversation);
		const id = String(result?.details?.id);
		expect(id).toMatch(/^b\d+$/u);
		expect(result).toMatchObject({
			toolName: "bash",
			isError: false,
			details: { background: true, id, log: `${dir}/${id}.log`, timeoutSeconds: 1800 },
		});
		expect(result?.text).toBe(
			[
				`后台命令 ${id} 开始跑了，最多跑 30 分；跑完后会收到一条以［后台命令 ${id} …］开头的消息。`,
				`输出写在 ${dir}/${id}.log，随时可以读。`,
				// 系统临时文件夹的路径带空格时（比如设了 TMPDIR），停止命令里的路径带单引号。
				`要停掉它：kill -- -$(cat ${shellQuote(`${dir}/${id}.pid`)})`,
			].join("\n"),
		);

		const [report] = await waitForReports(conversation);
		expect(report).toMatch(
			new RegExp(
				`^［后台命令 ${id} 跑完了，退出码 0，用了 \\d+ 秒］\\n命令：echo hello; sleep 1; echo world\\n完整输出在 ${literal(dir)}/${id}\\.log，最后一段：\\nhello\\nworld$`,
				"u",
			),
		);
		await waitForAnswer(conversation, "收到了");
		expect(existsSync(`${dir}/${id}.pid`)).toBe(false);
		expect(readFileSync(`${dir}/${id}.exit`, "utf8").trim()).toBe("0");
		// pi 的 bash 声明了结构化输出，后台的结果也要给，不然 pi-durable 每次都报 extension_error（B-7 部署后在服务器的日志里发现）。
		expect(logs.filter((line) => line.includes("后台报告"))).toEqual([]);
	}, 30_000);

	it("对话正忙时插话：当前这一步做完以后并进这一轮，模型在同一轮里接着回答，不另开一轮", async () => {
		const { faux, conversation } = await setup();
		faux.setResponses([
			calls(["bash", { command: "sleep 1; echo bg", run_in_background: true }], ["bash", { command: "sleep 4" }]),
			fauxAssistantMessage("看到了"),
			fauxAssistantMessage("不该用到"),
		]);
		await ask(conversation, "同时跑两条");
		const kinds = (await entries(conversation)).filter((entry) => entry.kind !== "pi.system");
		expect(kinds.map((entry) => entry.kind)).toEqual([
			"pi.user",
			"pi.assistant",
			"pi.tool-result",
			"pi.tool-result",
			"pi.user",
			"pi.assistant",
		]);
		expect(textOf(kinds[4]!)).toMatch(/^［后台命令 b\d+ 跑完了，退出码 0，用了 \d+ 秒］/u);
		expect(textOf(kinds[5]!)).toBe("看到了");
		await sleep(500);
		expect((await entries(conversation)).filter((entry) => entry.kind === "pi.assistant")).toHaveLength(2);
	}, 30_000);

	it("用结果里的停止命令停掉：整组被结束，送回实际的退出码 143", async () => {
		const { faux, conversation, dataDir } = await setup();
		faux.setResponses([
			calls(["bash", { command: "sleep 30 & sleep 31; echo late > late.txt", run_in_background: true }]),
			(context: ModelContext) => {
				const stop = /要停掉它：(.+)$/mu.exec(lastToolResult(context))?.[1] ?? "false";
				// 工具返回时后台任务可能还没起好包装脚本、.pid 还没写；假模型回得太快，先等一下再停。
				const command = `sleep 1; ${stop}`;
				return fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" });
			},
			fauxAssistantMessage("停了"),
			fauxAssistantMessage("知道了"),
			fauxAssistantMessage("知道了"),
		]);
		await ask(conversation, "起一条再停掉");
		const [, stop] = await results(conversation);
		expect(stop).toMatchObject({ toolName: "bash", isError: false });
		const [report] = await waitForReports(conversation);
		expect(report).toMatch(
			/^［后台命令 b\d+ 跑完了，退出码 143，用了 (不到 1 秒|\d+ 秒)］\n命令：sleep 30 & sleep 31; echo late > late.txt\n/u,
		);
		expect(report?.endsWith("最后一段：\n（没有输出）")).toBe(true);
		expect(existsSync(join(workspace(dataDir, conversation.id), "late.txt"))).toBe(false);
	}, 30_000);

	it("时限到了：整组被结束，送回超时被结束了；前台给的超时超过 600 秒时按后台跑", async () => {
		const { faux, conversation } = await setup();
		faux.setResponses([
			calls(
				["bash", { command: "echo begin; sleep 30", run_in_background: true, timeout: 2 }],
				["bash", { command: "echo quick", timeout: 900 }],
			),
			fauxAssistantMessage("开始了"),
			fauxAssistantMessage("知道了"),
			fauxAssistantMessage("知道了"),
		]);
		await ask(conversation, "两条");
		const [short, long] = await results(conversation);
		expect(short?.text).toContain("最多跑 2 秒");
		expect(long?.details).toMatchObject({ background: true, timeoutSeconds: 900 });
		expect(long?.text).toContain("最多跑 15 分");
		const found = await waitForReports(conversation, 2);
		const timedOut = found.find((text) => text.includes("超时"));
		expect(timedOut).toMatch(
			/^［后台命令 b\d+ 超时被结束了：跑满了 2 秒，可能已经跑了一部分］\n命令：echo begin; sleep 30\n已有的输出在 .+\.log，最后一段：\nbegin$/u,
		);
		expect(found.find((text) => text.includes("echo quick"))).toMatch(/^［后台命令 b\d+ 跑完了，退出码 0，用了 /u);
	}, 30_000);

	it("输出很长、是多字节的字：最后一段正好 2000 个字，开头没有被截开的半个字", async () => {
		const { faux, conversation } = await setup();
		// 一个字母加 3000 个汉字，共 9001 个字节：从末尾往前读时，开头落在一个汉字的中间。
		const command = "printf a; for i in $(seq 1 3000); do printf 字; done";
		faux.setResponses([
			calls(["bash", { command, run_in_background: true }]),
			fauxAssistantMessage("开始了"),
			fauxAssistantMessage("知道了"),
		]);
		await ask(conversation, "输出很多汉字");
		const [report] = await waitForReports(conversation);
		expect(report?.split("最后一段：\n")[1]).toBe("字".repeat(2000));
	}, 30_000);

	it("输出里大半是终端控制序列、去掉以后不到 2000 个字：开头照样没有被截开的半个字", async () => {
		const { faux, conversation } = await setup();
		// 1000 个汉字、1500 个改颜色的序列（各 4 个字节）和一个换行，共 9001 个字节：读到的最后 8004 个字节开头落在
		// 一个汉字的中间，去掉控制序列以后只剩 667 个字，取最后 2000 个字时开头那半个字不会被切掉。
		const command =
			"for i in $(seq 1 1000); do printf 字; done; for i in $(seq 1 1500); do printf '\\033[0m'; done; echo";
		faux.setResponses([
			calls(["bash", { command, run_in_background: true }]),
			fauxAssistantMessage("开始了"),
			fauxAssistantMessage("知道了"),
		]);
		await ask(conversation, "输出汉字和控制序列");
		const [report] = await waitForReports(conversation);
		expect(report?.split("最后一段：\n")[1]).toBe("字".repeat(667));
	}, 30_000);
});

describe.runIf(linux)("后台命令：上限、清理和 Esc", () => {
	it("所有对话里同时最多 10 条：第 11 条出错，不排队，出错说明列出正在跑的 10 条", async () => {
		const { faux, conversation, dir } = await setup();
		// 第一条的命令很长：出错说明里只写前 60 个字，加"…"。
		const long = `sleep 30 # ${"x".repeat(80)}`;
		const call = (index: number): [string, { command: string; run_in_background: boolean }] => [
			"bash",
			{ command: index === 0 ? long : "sleep 30", run_in_background: true },
		];
		faux.setResponses([
			calls(...Array.from({ length: 11 }, (_, index) => call(index))),
			fauxAssistantMessage("满了"),
		]);
		await ask(conversation, "起 11 条");
		const all = await results(conversation);
		expect(all.slice(0, 10).every((item) => !item.isError)).toBe(true);
		const last = all[10]!;
		expect(last.isError).toBe(true);
		// 工具抛出的错误由 pi-durable 写成 <harness> 诊断块，说明在块里。
		const lines = last.text.split("\n");
		expect(lines.some((line) => line.endsWith("后台命令最多同时跑 10 条，现在已经有 10 条："))).toBe(true);
		const listed = lines.filter((line) => line.startsWith("- b"));
		expect(listed).toHaveLength(10);
		// 路径只有安全字符时不加引号，否则用单引号包起来（shellQuote()）。
		const quote = shellQuote(dir) === dir ? "" : "'";
		listed.forEach((line, index) => {
			const head = index === 0 ? `sleep 30 # ${"x".repeat(49)}…` : "sleep 30";
			expect(line).toMatch(
				new RegExp(
					`^- (b\\d+)（本对话，跑了 (不到 1 秒|\\d+ 秒)）${literal(head)}；停止：kill -- -\\$\\(cat ${quote}${literal(dir)}/\\1\\.pid${quote}\\)$`,
					"u",
				),
			);
		});
		expect(last.text).toContain("等其中一条跑完，或者停掉不用的，再起新的。");
	}, 30_000);

	it("起新命令时删掉文件夹里 7 天前的文件，6 天前的留着", async () => {
		const { faux, conversation, dir } = await setup();
		mkdirSync(dir, { recursive: true });
		const now = Date.now() / 1000;
		for (const [name, days] of [
			["old.log", 8],
			["recent.log", 6],
		] as const) {
			writeFileSync(join(dir, name), "x");
			utimesSync(join(dir, name), now - days * 86_400, now - days * 86_400);
		}
		faux.setResponses([
			calls(["bash", { command: "true", run_in_background: true }]),
			fauxAssistantMessage("开始了"),
			fauxAssistantMessage("知道了"),
		]);
		await ask(conversation, "起一条");
		await waitForReports(conversation);
		expect(existsSync(join(dir, "old.log"))).toBe(false);
		expect(existsSync(join(dir, "recent.log"))).toBe(true);
	}, 30_000);

	it("按 Esc（对话的 abort，网关就这样调）停下这一轮，后台命令照常跑完、送回", async () => {
		const { faux, conversation, dataDir } = await setup();
		faux.setResponses([
			calls(
				["bash", { command: "sleep 2; echo done > done.txt", run_in_background: true }],
				["bash", { command: "echo fg-started; sleep 10" }],
			),
			fauxAssistantMessage("知道了"),
		]);
		const submission = await conversation.submit({ type: "input", content: "起一条，再跑一条前台的" }, ctx);
		await vi.waitFor(async () => expect((await results(conversation)).length).toBeGreaterThanOrEqual(1), {
			timeout: 10_000,
		});
		await sleep(300);
		await conversation.abort(ctx);
		expect((await submission.wait(ctx)).status).toBe("unanswered");
		const [report] = await waitForReports(conversation);
		expect(report).toMatch(/^［后台命令 b\d+ 跑完了，退出码 0/u);
		expect(readFileSync(join(workspace(dataDir, conversation.id), "done.txt"), "utf8").trim()).toBe("done");
	}, 30_000);
});

describe.runIf(linux)("后台命令遇到后端重启", () => {
	/** 在 dataDir 上启动后端，在一个新对话里起一条后台命令，等它真的开始跑（runs.txt 有一行），返回对话编号和任务编号。 */
	async function begin(dataDir: string, command: string) {
		const first = await start(dataDir);
		const conversation = await newConversation(first.server);
		first.faux.setResponses([
			calls(["bash", { command: `echo run >> runs.txt; ${command}`, run_in_background: true }]),
			fauxAssistantMessage("开始了"),
		]);
		await ask(conversation, "起一条");
		const [result] = await results(conversation);
		const runs = join(workspace(dataDir, conversation.id), "runs.txt");
		await vi.waitFor(() => expect(existsSync(runs) && readFileSync(runs, "utf8")).toBe("run\n"), { timeout: 10_000 });
		return { first, id: conversation.id, label: String(result?.details?.id), runs };
	}

	it("跑到一半时关掉后端再打开：命令被结束，重开后不再起，送回被打断了", async () => {
		const dataDir = await tempDataDir();
		const dir = bgDir(dataDir);
		const { first, id, label, runs } = await begin(dataDir, "echo started; sleep 3; echo end");
		await first.server.close();
		const second = await start(dataDir);
		second.faux.setResponses([fauxAssistantMessage("知道了")]);
		const conversation = (await second.server.harness.conversation(id as ConversationId, ctx))!;
		const [report] = await waitForReports(conversation);
		expect(report).toMatch(
			new RegExp(
				`^［后台命令 ${label} 没跑完：后端重启时被结束了，可能已经跑了一部分］\\n命令：echo run >> runs\\.txt; echo started; sleep 3; echo end（起于 \\d{4}-\\d{2}-\\d{2} 周. \\d{2}:\\d{2}）\\n已有的输出在 ${literal(dir)}/${label}\\.log，最后一段：\\nstarted$`,
				"u",
			),
		);
		await sleep(3_500);
		expect(readFileSync(runs, "utf8")).toBe("run\n");
		expect(readFileSync(`${dir}/${label}.log`, "utf8")).toBe("started\n");
	}, 40_000);

	it("同名的旧 .exit 还留着（数据库换回备份以后编号重用）：新命令被重启打断，送回被打断了，不借用旧的退出码", async () => {
		// 任务编号在新的数据目录上按同样的操作顺序分配：先在一个数据目录上走一遍，知道这条命令会叫什么。
		const rehearsal = await tempDataDir();
		bgDir(rehearsal);
		const dry = await begin(rehearsal, "sleep 30");
		await dry.first.server.close();

		const dataDir = await tempDataDir();
		const dir = bgDir(dataDir);
		mkdirSync(dir, { recursive: true });
		writeFileSync(`${dir}/${dry.label}.exit`, "0\n");
		const { first, id, label } = await begin(dataDir, "echo started; sleep 30; echo end");
		expect(label).toBe(dry.label);
		expect(existsSync(`${dir}/${label}.exit`)).toBe(false);
		await first.server.close();
		const second = await start(dataDir);
		second.faux.setResponses([fauxAssistantMessage("知道了")]);
		const conversation = (await second.server.harness.conversation(id as ConversationId, ctx))!;
		const [report] = await waitForReports(conversation);
		expect(report).toMatch(new RegExp(`^［后台命令 ${label} 没跑完：后端重启时被结束了，可能已经跑了一部分］`, "u"));
		expect(readFileSync(`${dir}/${label}.log`, "utf8")).toBe("started\n");
	}, 40_000);

	it("重启前已经跑完、消息还没送出去的：重开后照常送跑完了，不写用了多久", async () => {
		const dataDir = await tempDataDir();
		const dir = bgDir(dataDir);
		const { first, id, label } = await begin(dataDir, "sleep 30");
		await first.server.close();
		// 关掉后端时命令被结束了，包装脚本来不及写退出码；这里补上，当作它在关之前已经跑完。
		writeFileSync(`${dir}/${label}.exit`, "0\n");
		const second = await start(dataDir);
		second.faux.setResponses([fauxAssistantMessage("知道了")]);
		const conversation = (await second.server.harness.conversation(id as ConversationId, ctx))!;
		const [report] = await waitForReports(conversation);
		expect(report).toBe(
			[
				`［后台命令 ${label} 跑完了，退出码 0］`,
				"命令：echo run >> runs.txt; sleep 30",
				`完整输出在 ${dir}/${label}.log，最后一段：`,
				"（没有输出）",
			].join("\n"),
		);
	}, 40_000);

	it("跑到一半时后端进程被强行结束：命令随之被结束，重开后不再起，送回被打断了", async () => {
		const dataDir = await tempDataDir();
		const dir = bgDir(dataDir);
		const spawned = await spawnServer(dataDir, {
			bash: "echo run >> runs.txt; echo started; sleep 3; echo end",
			bashBackground: true,
			answers: ["开始了"],
		});
		onTestFinished(() => killChild(spawned.child));
		expect(spawned.port).toBeDefined();
		const client = await connect(spawned.port!, readFileSync(join(dataDir, "token"), "utf8"));
		// #1 是 Router，没有 bash：在新建的 worker 里起命令。
		const worker = await createWorker(client);
		await client.request({ type: "watch", conversationId: worker });
		await client.request({ type: "submit", conversationId: worker, requestId: "r-1", text: "起一条" });
		const runs = join(workspace(dataDir, worker), "runs.txt");
		await vi.waitFor(() => expect(existsSync(runs) && readFileSync(runs, "utf8")).toBe("run\n"), { timeout: 10_000 });
		await killChild(spawned.child);
		const second = await start(dataDir);
		second.faux.setResponses([fauxAssistantMessage("知道了")]);
		const conversation = (await second.server.harness.conversation(worker as ConversationId, ctx))!;
		const [report] = await waitForReports(conversation);
		expect(report).toMatch(/^［后台命令 b\d+ 没跑完：后端重启时被结束了，可能已经跑了一部分］\n/u);
		expect(report?.endsWith("最后一段：\nstarted")).toBe(true);
		await sleep(3_500);
		expect(readFileSync(runs, "utf8")).toBe("run\n");
		const label = /^［后台命令 (b\d+) /u.exec(report!)?.[1];
		expect(readFileSync(join(dir, `${label}.log`), "utf8")).toBe("started\n");
	}, 40_000);
});
