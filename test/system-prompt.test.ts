import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, type Message } from "@earendil-works/pi-ai";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { describe, expect, it } from "vitest";
import type { ConversationSummary, Result } from "../src/protocol/messages.ts";
import {
	environmentText,
	localSkillsRoot,
	sandboxEnvironmentText,
	stampMessage,
	tgaExtension,
	timeStamp,
} from "../src/server/extension.ts";
import { Skills } from "../src/server/skills/catalog.ts";
import { ExaConnection } from "../src/server/web/web-search.ts";
import { createWorker, type TestClient } from "./fixtures/test-client.ts";
import { startTestServer } from "./fixtures/test-server.ts";
import { answers, entriesOf, isIdle, messageText, userTexts } from "./fixtures/view.ts";

/** 系统时区。后端和测试在同一个进程里，读到的是同一个。 */
const systemZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

/** 时间标记的样子。 */
const STAMP = /^\[\d{4}-\d{2}-\d{2} 周[一二三四五六日] \d{2}:\d{2} [+-]\d{2}:\d{2}\] /;

/** 回应成功时的 value；失败时抛出，带上错误码和原因。 */
function okValue<T>(result: Result): T {
	if (!result.ok) throw new Error(`请求失败：${result.error.code} ${result.error.message}`);
	return result.value as T;
}

let nextRequest = 0;

/** 新建一个 worker 并开始看它，返回编号（#1 是 Router，TGA 的系统提示在 worker 里，规格 3.11）。 */
async function watchWorker(client: TestClient): Promise<number> {
	const worker = await createWorker(client);
	okValue(await client.request({ type: "watch", conversationId: worker }));
	return worker;
}

/** 在一个对话里发一条消息，等到对话空闲、一共有 count 条回答。 */
async function ask(client: TestClient, conversationId: number, text: string, count: number): Promise<void> {
	nextRequest++;
	okValue(await client.request({ type: "submit", conversationId, requestId: `r-${nextRequest}`, text }));
	await client.waitFor(() => {
		const view = client.views.get(conversationId);
		return answers(view).length === count && isIdle(view) ? true : undefined;
	});
}

/** 假模型的一种回答：先把这次请求的消息记进 requests，再回 answer。 */
function recordTo(requests: (readonly Message[])[], answer: string) {
	return (context: { messages: readonly Message[] }) => {
		requests.push(context.messages);
		return fauxAssistantMessage(answer);
	};
}

/** 请求里系统消息带的某个片段；有好几条时取最后一条，没有时为 undefined。 */
function sectionOf(messages: readonly Message[], key: string): string | undefined {
	const latest = messages.findLast((message) => message.role === "system" && message.sections?.[key]);
	return latest?.role === "system" ? (latest.sections?.[key] ?? undefined) : undefined;
}

/** 请求里系统消息带的 environment 片段；有好几条时取最后一条，没有时为 undefined。 */
function environmentOf(messages: readonly Message[]): string | undefined {
	return sectionOf(messages, "environment");
}

/** 一次请求的用户消息。 */
function userMessages(messages: readonly Message[]): Extract<Message, { role: "user" }>[] {
	return messages.filter((message) => message.role === "user");
}

/** 发给模型的一次请求是不是 pi-durable 的压缩摘要请求。 */
function isSummaryRequest(messages: readonly Message[]): boolean {
	const first = messages[0];
	return first?.role === "system" && messageText(first).startsWith("You are a context summarization assistant");
}

/** 一条消息是不是压缩摘要（不管有没有被加上时间标记）。 */
function isSummary(message: Message): boolean {
	return message.role === "user" && messageText(message).includes("compacted into the following summary");
}

describe("时间标记的格式", () => {
	it("按给定时区写日期、星期、时分和那一刻的时差", () => {
		expect(timeStamp(Date.parse("2026-12-07T12:10:00Z"), "Asia/Shanghai")).toBe("[2026-12-07 周一 20:10 +08:00]");
		// 零点那一小时写成 00。
		expect(timeStamp(Date.parse("2026-12-06T16:05:00Z"), "Asia/Shanghai")).toBe("[2026-12-07 周一 00:05 +08:00]");
		// 有夏令时的时区：冬天和夏天的时差不同。
		expect(timeStamp(Date.parse("2026-01-15T15:04:00Z"), "Europe/Berlin")).toBe("[2026-01-15 周四 16:04 +01:00]");
		expect(timeStamp(Date.parse("2026-07-15T15:04:00Z"), "Europe/Berlin")).toBe("[2026-07-15 周三 17:04 +02:00]");
		// 时差为零，以及时差不是整点。
		expect(timeStamp(Date.parse("2026-03-01T00:05:00Z"), "UTC")).toBe("[2026-03-01 周日 00:05 +00:00]");
		expect(timeStamp(Date.parse("2026-03-01T00:05:00Z"), "Asia/Kolkata")).toBe("[2026-03-01 周日 05:35 +05:30]");
	});
});

describe("给消息加时间标记", () => {
	const at = Date.parse("2026-12-07T12:10:00Z");
	const stamp = "[2026-12-07 周一 20:10 +08:00]";

	it("文字消息在开头加标记和空格；内容是列表时在最前面加一段只有标记的文字；原来的消息不变", () => {
		const text: Message = { role: "user", content: "你好", timestamp: at };
		expect(stampMessage(text, "Asia/Shanghai")).toEqual({ ...text, content: `${stamp} 你好` });
		expect(text.content).toBe("你好");

		const image = { type: "image", data: "AAAA", mimeType: "image/png" } as const;
		const list: Message = { role: "user", content: [{ type: "text", text: "看这张图" }, image], timestamp: at };
		expect(stampMessage(list, "Asia/Shanghai")).toEqual({
			...list,
			content: [{ type: "text", text: stamp }, { type: "text", text: "看这张图" }, image],
		});
		expect(list.content).toHaveLength(2);
	});

	it("压缩摘要和其他角色的消息原样返回", () => {
		const summary: Message = {
			role: "user",
			content: [
				{
					type: "text",
					text: "The conversation history before this point was compacted into the following summary:\n\n<summary>\n摘要\n</summary>",
				},
			],
			timestamp: at,
		};
		expect(stampMessage(summary, "Asia/Shanghai")).toBe(summary);
		const system: Message = { role: "system", content: "说明", timestamp: at };
		expect(stampMessage(system, "Asia/Shanghai")).toBe(system);
	});
});

describe("系统提示片段的内容", () => {
	it("Windows：写明 Git Bash、路径写法和时区，路径写成正斜杠", () => {
		const text = environmentText({
			platform: "win32",
			workspace: "C:\\data\\workspace\\41",
			dataDir: "C:\\data",
			timeZone: "Asia/Shanghai",
		});
		expect(text).toBe(
			[
				"系统：Windows。bash 工具用的是 Git Bash。",
				"工作文件夹：C:/data/workspace/41。bash 在这里执行，读写文件时的相对路径也从这里算起。除了工作文件夹和 C:/data/workspace/skills（skill 都在这里），不要读取 C:/data 里的其他文件，那里存着密钥和所有对话。",
				"路径：读、写、编辑文件的工具只认 Windows 路径，写成 C:/Users/... 的形式；bash 输出里的 /c/Users/... 要先改写成这种形式，再交给这些工具。",
				"时间：用户每条消息开头的方括号里是这条消息的发送时间（日期、星期、时分和时差，按 Asia/Shanghai 时区）。要知道现在的准确时间，用 bash 运行 date。回复里不要加这种标记。",
				"长的结果（报告、表格、整理好的资料）写进工作文件夹里的文件，回答里给要点和路径。",
			].join("\n"),
		);
	});

	it("其他系统：只写系统名，没有路径写法那一句，路径照原样", () => {
		const lines = environmentText({
			platform: "linux",
			workspace: "/srv/tga/workspace/41",
			dataDir: "/srv/tga",
			timeZone: "UTC",
		}).split("\n");
		expect(lines).toHaveLength(4);
		expect(lines[0]).toBe("系统：Linux。");
		expect(lines[1]).toContain("工作文件夹：/srv/tga/workspace/41。");
		expect(lines[1]).toContain(
			"除了工作文件夹和 /srv/tga/workspace/skills（skill 都在这里），不要读取 /srv/tga 里的其他文件",
		);
		expect(lines[2]).toContain("按 UTC 时区");
		expect(lines[3]).toBe("长的结果（报告、表格、整理好的资料）写进工作文件夹里的文件，回答里给要点和路径。");
	});

	it("容器模式：写明这是 agent 自己的电脑、重建时保留什么，不写数据目录；工作文件夹是容器里的路径；有浏览器", () => {
		expect(sandboxEnvironmentText({ workspace: "/workspace/41", timeZone: "Asia/Shanghai" })).toBe(
			[
				"系统：Linux。这是专门给你用的一台电脑（容器），你是 root，可以自己安装软件（apt、pip、npm 等）。这台电脑重建时，装过的软件和 /workspace 以外的文件都会清掉，/workspace 里的文件保留。",
				"工作文件夹：/workspace/41。bash 在这里执行，读写文件时的相对路径也从这里算起。",
				"浏览器：这台电脑装了 agent-browser，经 bash 使用。每个对话有自己的浏览器，每条命令都已经带着这个对话的会话名（环境变量 AGENT_BROWSER_SESSION），不用自己生成会话名，也不用加 --session。web_fetch 读不到的网页（比如要运行脚本才显示内容的），或者要在网页上点击、填写时，才用它。第一次用之前先运行 agent-browser skills get core 读使用手册；用完运行 agent-browser close，这台电脑的内存有限。现在不支持登录网站：遇到要登录的，告诉用户，不要在对话里向用户要密码。",
				"时间：用户每条消息开头的方括号里是这条消息的发送时间（日期、星期、时分和时差，按 Asia/Shanghai 时区）。要知道现在的准确时间，用 bash 运行 date。回复里不要加这种标记。",
				"长的结果（报告、表格、整理好的资料）写进工作文件夹里的文件，回答里给要点和路径。",
			].join("\n"),
		);
	});

	it("子 agent：工作文件夹是自己的，另写上一级是主 agent 的工作文件夹；本机模式的不要读取以主 agent 的工作文件夹为界", () => {
		const local = environmentText({
			platform: "win32",
			workspace: "C:\\data\\workspace\\41\\a5400",
			mainWorkspace: "C:\\data\\workspace\\41",
			dataDir: "C:\\data",
			timeZone: "Asia/Shanghai",
		}).split("\n");
		expect(local[1]).toBe(
			"工作文件夹：C:/data/workspace/41/a5400。bash 在这里执行，读写文件时的相对路径也从这里算起。上一级 C:/data/workspace/41 是主 agent 的工作文件夹。除了主 agent 的工作文件夹和 C:/data/workspace/skills（skill 都在这里），不要读取 C:/data 里的其他文件，那里存着密钥和所有对话。",
		);
		const sandbox = sandboxEnvironmentText({
			workspace: "/workspace/41/a5400",
			mainWorkspace: "/workspace/41",
			timeZone: "Asia/Shanghai",
		}).split("\n");
		expect(sandbox[1]).toBe(
			"工作文件夹：/workspace/41/a5400。bash 在这里执行，读写文件时的相对路径也从这里算起。上一级 /workspace/41 是主 agent 的工作文件夹。",
		);
		expect(sandbox).toHaveLength(5);
	});

	it("所有对话的片段都没有\u201c先问用户\u201d（DECISIONS 2026-12-11）", () => {
		const texts = [
			environmentText({ platform: "win32", workspace: "C:\\d\\workspace\\1", dataDir: "C:\\d", timeZone: "UTC" }),
			environmentText({ platform: "linux", workspace: "/d/workspace/1", dataDir: "/d", timeZone: "UTC" }),
			sandboxEnvironmentText({ workspace: "/workspace/1", timeZone: "UTC" }),
			sandboxEnvironmentText({ workspace: "/workspace/1/a2", mainWorkspace: "/workspace/1", timeZone: "UTC" }),
		];
		for (const text of texts) expect(text).not.toContain("先问用户");
	});

	it("片段拿不到 TGA 的执行环境时抛错，不返回空：这样 pi-durable 沿用已经显示的内容", async () => {
		// 片段 environment、skills 用不到记忆、取消定时任务的函数和整理任务的定义；skill 的目录在看文件夹之前就因为没有执行环境抛错。
		const sections = tgaExtension(
			"data",
			{ exa: new ExaConnection(), log: () => {} },
			undefined as never,
			new Skills("data", () => {}),
			undefined as never,
			undefined as never,
			undefined as never,
		).sections;
		const environment = sections?.find((item) => item.key === "environment");
		const skills = sections?.find((item) => item.key === "skills");
		if (environment === undefined || skills === undefined) throw new Error("TGA 扩展没有片段 environment 或 skills");
		// 没有执行环境，或者是别的执行环境（没有系统和数据目录可取）。
		for (const env of [undefined, new NodeExecutionEnv({ cwd: "." })]) {
			expect(() => environment.render({ env } as never, BACKGROUND_CONTEXT)).toThrow("没有执行环境");
			await expect(async () => skills.render({ env } as never, BACKGROUND_CONTEXT)).rejects.toThrow("没有执行环境");
		}
	});
});

describe("发给模型的请求", () => {
	it("系统消息里有运行环境的片段；连续两次请求只有一条 pi.system，片段不变", async () => {
		const { faux, connect, dataDir } = await startTestServer();
		const requests: (readonly Message[])[] = [];
		faux.setResponses([recordTo(requests, "第一条回答"), recordTo(requests, "第二条回答")]);
		const client = await connect();
		const worker = await watchWorker(client);
		await ask(client, worker, "第一个问题", 1);
		await ask(client, worker, "第二个问题", 2);

		const expected = environmentText({
			platform: process.platform,
			workspace: join(dataDir, "workspace", String(worker)),
			dataDir,
			timeZone: systemZone,
		});
		const tagged = `<environment>\n${expected}\n</environment>`;
		expect(requests.map(environmentOf)).toEqual([tagged, tagged]);
		expect(entriesOf(client.views.get(worker), "pi.system")).toHaveLength(1);
	});

	it("片段 skills 一直有，内置的两本在里面；放进一个 skill 以后，下一次请求的目录就有它、多一条 pi.system；只改正文不多", async () => {
		const { faux, connect, dataDir } = await startTestServer();
		const requests: (readonly Message[])[] = [];
		faux.setResponses([recordTo(requests, "一"), recordTo(requests, "二"), recordTo(requests, "三")]);
		const client = await connect();
		const worker = await watchWorker(client);
		const root = localSkillsRoot(process.platform, dataDir);

		await ask(client, worker, "第一个问题", 1);
		const first = sectionOf(requests[0]!, "skills");
		expect(first).toMatch(/^<skills>\nskill 是针对某类任务的操作手册。/);
		for (const name of ["tga-skill-creator", "tga-skill-installer"]) {
			expect(first).toContain(`\n- ${name}（${root}/${name}/SKILL.md）\n  `);
		}
		expect(first).not.toContain("pdf（");
		expect(entriesOf(client.views.get(worker), "pi.system")).toHaveLength(1);

		// 不重启后端，直接放进一本。
		const path = join(dataDir, "workspace", "skills", "pdf", "SKILL.md");
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, "---\nname: pdf\ndescription: 处理 PDF。\n---\n\n# 做法\n");
		await ask(client, worker, "第二个问题", 2);
		const second = sectionOf(requests[1]!, "skills");
		expect(second).toContain(`\n- pdf（${root}/pdf/SKILL.md）\n  处理 PDF。\n`);
		expect(entriesOf(client.views.get(worker), "pi.system")).toHaveLength(2);

		await writeFile(path, "---\nname: pdf\ndescription: 处理 PDF。\n---\n\n# 新的做法\n\n先看页数。\n");
		await ask(client, worker, "第三个问题", 3);
		expect(sectionOf(requests[2]!, "skills")).toBe(second);
		expect(entriesOf(client.views.get(worker), "pi.system")).toHaveLength(2);
	});

	it("用户消息开头带发送时间；存下来的消息和对话列表的标题都不带", async () => {
		const { faux, connect } = await startTestServer();
		const requests: (readonly Message[])[] = [];
		faux.setResponses([recordTo(requests, "现在是下午"), recordTo(requests, "不客气")]);
		const client = await connect();
		const worker = await watchWorker(client);
		const before = Date.now();
		await ask(client, worker, "现在几点？", 1);
		const after = Date.now();
		await ask(client, worker, "谢谢", 2);

		const [first, second] = requests.map(userMessages);
		// 时间是消息放进对话的时刻，按系统时区写。
		const sent = first![0]!;
		expect(sent.timestamp).toBeGreaterThanOrEqual(before);
		expect(sent.timestamp).toBeLessThanOrEqual(after);
		expect(messageText(sent)).toBe(`${timeStamp(sent.timestamp, systemZone)} 现在几点？`);
		// 第二次请求里，旧消息的标记和第一次一模一样（不打乱缓存），新消息也带标记。
		expect(second!.map(messageText)).toEqual([
			messageText(sent),
			`${timeStamp(second![1]!.timestamp, systemZone)} 谢谢`,
		]);

		// 存储不变，所以 CLI 显示的内容也不带标记。
		expect(userTexts(client.views.get(worker))).toEqual(["现在几点？", "谢谢"]);
		const { items } = okValue<{ items: ConversationSummary[] }>(await client.request({ type: "list" }));
		expect(items.find((item) => item.conversationId === worker)?.title).toBe("现在几点？");
	});

	it("压缩摘要不带时间标记，之后的用户消息照常带", async () => {
		// 和 conversation.test.ts 里压缩的测试一样：上下文窗口设成 3 万，发几条约 1 万 token 的消息，用 pi-durable 的默认设置触发压缩。
		const { faux, connect } = await startTestServer({ contextWindow: 30_000 });
		let afterCompaction: readonly Message[] | undefined;
		faux.setResponses(
			Array.from({ length: 20 }, () => (context: { messages: readonly Message[] }) => {
				if (isSummaryRequest(context.messages)) return fauxAssistantMessage("摘要：用户发了几条很长的消息。");
				if (context.messages.some(isSummary)) afterCompaction = context.messages;
				return fauxAssistantMessage("收到");
			}),
		);
		const client = await connect();
		const worker = await watchWorker(client);

		const long = "这是一条很长的消息。".repeat(4200);
		let turns = 0;
		while (entriesOf(client.views.get(worker), "pi.compaction").length === 0 && turns < 6) {
			turns++;
			await ask(client, worker, `第 ${turns} 条：${long}`, turns);
		}
		expect(entriesOf(client.views.get(worker), "pi.compaction").length).toBeGreaterThan(0);
		await ask(client, worker, "压缩之后还能接着聊吗？", turns + 1);

		const summary = afterCompaction?.find(isSummary);
		expect(summary).toBeDefined();
		expect(messageText(summary!)).toMatch(/^The conversation history before this point was compacted/);
		const last = userMessages(afterCompaction!).at(-1)!;
		expect(messageText(last)).toBe(`${timeStamp(last.timestamp, systemZone)} 压缩之后还能接着聊吗？`);
		expect(messageText(last)).toMatch(STAMP);
	}, 30_000);
});
