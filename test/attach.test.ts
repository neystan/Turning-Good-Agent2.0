// 自动附上笔记（阶段文档 B-5 的 6.4、6.7）：假模型记下每次请求的消息，看用户消息后面附了什么；
// 另外看附上记录、原始对话、协议的请求和推送。
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type AssistantMessage, fauxAssistantMessage, type Message, type UserMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import type { Result } from "../src/protocol/messages.ts";
import { ATTACH_HEADER, withAttached } from "../src/server/memory/recall.ts";
import {
	ask,
	calls,
	entries,
	newConversation,
	results,
	start,
	tempDataDir,
	userEntryIds,
} from "./fixtures/memory-server.ts";
import { connect } from "./fixtures/test-client.ts";

/** 用户消息开头的时间标记。 */
const STAMP = /^\[\d{4}-\d{2}-\d{2} 周. \d{2}:\d{2} [+-]\d{2}:\d{2}\]\s/;

/** 一次请求里各条用户消息的文字，去掉开头的时间标记；带图片的消息，各段文字用换行连起来，图片写成 [图片]。 */
function userTexts(messages: readonly Message[]): string[] {
	return messages.flatMap((message) => {
		if (message.role !== "user") return [];
		const { content } = message;
		const text =
			typeof content === "string"
				? content
				: content.map((block) => (block.type === "text" ? block.text : "[图片]")).join("\n");
		return [text.replace(STAMP, "")];
	});
}

/** 附上的笔记那一段里的各行（不含开头的说明）；没有附上时为空数组。 */
function attachedLines(text: string): string[] {
	const at = text.indexOf(ATTACH_HEADER);
	if (at === -1) return [];
	return text
		.slice(at + ATTACH_HEADER.length)
		.split("\n")
		.slice(1);
}

/** 假模型的回答函数：先记下这次请求的消息，再给出 answer。 */
function recorded(requests: (readonly Message[])[], answer: AssistantMessage) {
	return (context: { messages: readonly Message[] }) => {
		requests.push(context.messages);
		return answer;
	};
}

/** 写一个全局笔记文件，每条是手写的一行。 */
async function writeGlobal(dataDir: string, notes: readonly string[]): Promise<void> {
	await writeFile(
		join(dataDir, "memory", "global.md"),
		`# 全局笔记\n\n${notes.map((note) => `- ${note}\n`).join("")}`,
	);
}

/** 回应成功时的 value；失败时抛出。 */
function okValue<T>(result: Result): T {
	if (!result.ok) throw new Error(`请求失败：${result.error.code} ${result.error.message}`);
	return result.value as T;
}

describe("自动附上", () => {
	it("只附全局和本对话的；分数不到第一名一半的不附；格式是空一行、说明、每条一行", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		const other = await newConversation(server);
		const daily = server.daily;
		await writeGlobal(dataDir, ["用户的车险 2027-03-15 到期，打算换一家保险公司", "用户的车是白色的卡罗拉"]);
		await mkdir(join(dataDir, "memory", "conversations"));
		await writeFile(join(dataDir, "memory", "conversations", `${daily.id}.md`), "- 车险到期前要比价\n");
		await writeFile(join(dataDir, "memory", "conversations", `${other.id}.md`), "- 车险到期以后要续保\n");
		const requests: (readonly Message[])[] = [];
		faux.setResponses([recorded(requests, fauxAssistantMessage("好的"))]);
		await ask(daily, "我的车险快到期了");

		const [text = ""] = userTexts(requests[0] ?? []);
		expect(text.startsWith(`我的车险快到期了\n\n${ATTACH_HEADER}\n- `)).toBe(true);
		const lines = attachedLines(text);
		expect(lines.map((line) => line.replace(/（[^（]+）$/, "")).sort()).toEqual(
			["- 用户的车险 2027-03-15 到期，打算换一家保险公司", "- 车险到期前要比价"].sort(),
		);
		expect(lines.find((line) => line.startsWith("- 车险到期前要比价"))).toMatch(/（h[0-9a-f]{8}，本对话，手写）$/);
		expect(lines.find((line) => line.startsWith("- 用户的车险"))).toMatch(/（h[0-9a-f]{8}，全局，手写）$/);
		// 别的对话独享的、只沾了一点边的（"车"不成词）没有附上。
		expect(text).not.toContain("续保");
		expect(text).not.toContain("卡罗拉");
	});

	it("手工把一条笔记从对话的文件挪到全局：编号和来源不变，附上记录里不清掉", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		const daily = server.daily;
		faux.setResponses([
			calls(["note", { action: "add", scope: "conversation", content: "车险报价：B 公司 3900 元" }]),
			fauxAssistantMessage("记下了"),
			fauxAssistantMessage("好的"),
		]);
		await ask(daily, "记一下车险报价");
		await ask(daily, "车险报价是多少");
		const id = (await results(daily))[0]?.details?.id as string;
		const records = join(dataDir, "memory", "attached", `${daily.id}.jsonl`);
		expect(await readFile(records, "utf8")).toContain(id);

		// 把那条的两行从对话的文件剪下来，加到 global.md 里。
		const own = join(dataDir, "memory", "conversations", `${daily.id}.md`);
		const lines = (await readFile(own, "utf8")).split("\n");
		await writeFile(own, [...lines.slice(0, 2), ""].join("\n"));
		await writeFile(join(dataDir, "memory", "global.md"), ["# 全局笔记", "", ...lines.slice(2, 4), ""].join("\n"));
		faux.setResponses([
			calls(["recall", { action: "search_notes", query: "车险 报价" }]),
			fauxAssistantMessage("查完了"),
		]);
		await ask(daily, "查一下");
		expect((await results(daily)).at(-1)?.text).toContain(`（${id}，全局，记于 `);
		expect(await readFile(records, "utf8")).toContain(id);
	});

	it("从别的对话的文件挪到全局，下一次请求在另一个对话里（只看全局和这个对话的文件）：一样不算删掉", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		const other = await newConversation(server);
		faux.setResponses([
			calls(["note", { action: "add", scope: "conversation", content: "车险报价：B 公司 3900 元" }]),
			fauxAssistantMessage("记下了"),
			fauxAssistantMessage("好的"),
		]);
		await ask(other, "记一下车险报价");
		await ask(other, "车险报价是多少");
		const id = (await results(other))[0]?.details?.id as string;
		const records = join(dataDir, "memory", "attached", `${other.id}.jsonl`);
		expect(await readFile(records, "utf8")).toContain(id);

		const own = join(dataDir, "memory", "conversations", `${other.id}.md`);
		const lines = (await readFile(own, "utf8")).split("\n");
		await writeFile(own, [...lines.slice(0, 2), ""].join("\n"));
		await writeFile(join(dataDir, "memory", "global.md"), ["# 全局笔记", "", ...lines.slice(2, 4), ""].join("\n"));
		const requests: (readonly Message[])[] = [];
		faux.setResponses([recorded(requests, fauxAssistantMessage("好的"))]);
		await ask(server.daily, "车险报价");
		expect(attachedLines(userTexts(requests[0] ?? [])[0] ?? "")).toEqual([
			expect.stringContaining(`（${id}，全局，记于 `),
		]);
		expect(await readFile(records, "utf8")).toContain(id);
	});

	it("附上记录的文件末尾没有换行（上次写到一半）：新的记录另起一行，半截的那行跳过、记一行日志", async () => {
		const dataDir = await tempDataDir();
		const { server, faux, logs } = await start(dataDir);
		await writeGlobal(dataDir, ["用户常去的火锅店在城东"]);
		await mkdir(join(dataDir, "memory", "attached"), { recursive: true });
		const path = join(dataDir, "memory", "attached", `${server.daily.id}.jsonl`);
		const half = '{"time":1,"entryId":1,"notes":[';
		await writeFile(path, half);
		faux.setResponses([fauxAssistantMessage("好的")]);
		await ask(server.daily, "想吃火锅");
		const lines = (await readFile(path, "utf8")).split("\n");
		expect(lines[0]).toBe(half);
		const record = JSON.parse(lines[1] ?? "") as { notes: { content: string }[] };
		expect(record.notes.map((note) => note.content)).toEqual(["用户常去的火锅店在城东"]);
		expect(lines.slice(2)).toEqual([""]);
		expect(logs).toContain(`附上记录 ${path} 有 1 行认不出，跳过`);
	});

	it("最多附 5 条", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		await writeGlobal(
			dataDir,
			Array.from({ length: 7 }, (_, n) => `火锅店的第 ${n + 1} 家候选`),
		);
		const requests: (readonly Message[])[] = [];
		faux.setResponses([recorded(requests, fauxAssistantMessage("好的"))]);
		await ask(server.daily, "想吃火锅");
		expect(attachedLines(userTexts(requests[0] ?? [])[0] ?? "")).toHaveLength(5);
	});

	it("同一条消息只找一次：回答中途的下一轮、出错重试、后端重启以后，附上的都一样，中间新记的相关笔记不附", async () => {
		const dataDir = await tempDataDir();
		const first = await start(dataDir);
		await writeGlobal(dataDir, ["用户的车险 2027-03-15 到期"]);
		const requests: (readonly Message[])[] = [];
		first.faux.setResponses([
			recorded(
				requests,
				calls(["note", { action: "add", scope: "global", content: "车险报价：B 公司 3900 元，车险快到期了" }]),
			),
			// 可以重试的出错：pi-durable 等一会儿（默认 2 秒）再请求一次。
			recorded(requests, fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded" })),
			recorded(requests, fauxAssistantMessage("好的")),
		]);
		await ask(first.server.daily, "车险快到期了");
		expect(requests).toHaveLength(3);
		const texts = requests.map((messages) => userTexts(messages)[0]);
		expect(new Set(texts).size).toBe(1);
		expect(attachedLines(texts[0] ?? "")).toEqual([expect.stringMatching(/^- 用户的车险 2027-03-15 到期（h/)]);
		await first.server.close();

		const second = await start(dataDir);
		const later: (readonly Message[])[] = [];
		second.faux.setResponses([recorded(later, fauxAssistantMessage("3900 元"))]);
		await ask(second.server.daily, "报价是多少");
		const [old, fresh = ""] = userTexts(later[0] ?? []);
		expect(old).toBe(texts[0]);
		// 新消息附上新记的报价；已经附在上文里的那条不再附。
		expect(attachedLines(fresh)).toEqual([
			expect.stringMatching(/^- 车险报价：B 公司 3900 元，车险快到期了（n\d+，全局，记于 /),
		]);
	}, 30_000);

	it("笔记改了：旧消息后面仍是当时的原文，上文里附过的不再附；新对话附上新的内容和说明", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		const daily = server.daily;
		faux.setResponses([
			calls(["note", { action: "add", scope: "global", content: "用户打算换一家车险公司" }]),
			fauxAssistantMessage("记下了"),
		]);
		await ask(daily, "我打算换车险公司");
		const [added] = await results(daily);
		const id = added?.details?.id as string;

		const requests: (readonly Message[])[] = [];
		faux.setResponses([
			recorded(requests, fauxAssistantMessage("好的")),
			recorded(requests, calls(["note", { action: "edit", id, content: "用户决定把车险换到 B 公司" }])),
			recorded(requests, fauxAssistantMessage("改好了")),
		]);
		await ask(daily, "车险公司的事");
		await ask(daily, "车险就换 B 公司吧");
		const [, attachedOnce = ""] = userTexts(requests[0] ?? []);
		expect(attachedLines(attachedOnce)).toEqual([expect.stringMatching(/^- 用户打算换一家车险公司（/)]);
		// 改完以后的那次请求：上一条消息后面一字不变，这条新消息不再附它（上文里已经有了）。
		const after = userTexts(requests[2] ?? []);
		expect(after[1]).toBe(attachedOnce);
		expect(attachedLines(after[2] ?? "")).toEqual([]);

		const other = await newConversation(server);
		const fresh: (readonly Message[])[] = [];
		faux.setResponses([recorded(fresh, fauxAssistantMessage("好的"))]);
		await ask(other, "车险换到哪家了");
		expect(attachedLines(userTexts(fresh[0] ?? [])[0] ?? "")).toEqual([
			expect.stringMatching(
				new RegExp(
					`^- 用户决定把车险换到 B 公司（${id}，全局，最后改于 \\d{4}-\\d{2}-\\d{2}；记于对话 ${daily.id} 条目 \\d+，在对话 ${daily.id} 改过）$`,
				),
			),
		]);
	});

	it("压缩以后，被压缩掉的消息附过的笔记可以再附", async () => {
		const dataDir = await tempDataDir();
		// pi-durable 默认保留最近约 2 万 token，上下文窗口 3 万时，几条 1 万 token 的消息就会触发压缩。
		const { server, faux } = await start(dataDir, { contextWindow: 30_000 });
		await writeGlobal(dataDir, ["用户的车险 2027-03-15 到期"]);
		const requests: (readonly Message[])[] = [];
		faux.setResponses(
			Array.from({ length: 20 }, () => (context: { messages: readonly Message[] }) => {
				requests.push(context.messages);
				const first = context.messages[0];
				const summary =
					first?.role === "system" &&
					typeof first.content === "string" &&
					first.content.startsWith("You are a context summarization assistant");
				return fauxAssistantMessage(summary ? "摘要：用户说车险快到期了，后来发了几条很长的消息。" : "收到");
			}),
		);
		const daily = server.daily;
		await ask(daily, "车险快到期了");
		const long = "这是一条很长的消息。".repeat(4200);
		for (let turn = 1; turn <= 6; turn++) {
			if ((await entries(daily)).some((entry) => entry.kind === "pi.compaction")) break;
			await ask(daily, `第 ${turn} 条：${long}`);
		}
		expect((await entries(daily)).some((entry) => entry.kind === "pi.compaction")).toBe(true);
		await ask(daily, "车险到期前要准备什么");
		const last = userTexts(requests.at(-1) ?? []);
		expect(attachedLines(last.at(-1) ?? "")).toEqual([expect.stringMatching(/^- 用户的车险 2027-03-15 到期（/)]);
	}, 60_000);

	it("删掉笔记：所有对话的附上记录里都清掉，下一次请求不再附；手工删掉的也一样", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		const daily = server.daily;
		const other = await newConversation(server);
		await writeGlobal(dataDir, ["用户的猫叫豆豆", "用户的狗叫旺财"]);
		const requests: (readonly Message[])[] = [];
		faux.setResponses([
			recorded(requests, fauxAssistantMessage("好的")),
			recorded(requests, fauxAssistantMessage("好的")),
		]);
		await ask(daily, "猫叫什么");
		await ask(other, "狗叫什么");
		const cat = /（(h[0-9a-f]{8})，/.exec(userTexts(requests[0] ?? [])[0] ?? "")?.[1];
		expect(cat).toBeDefined();

		// 模型删掉猫的那条。
		faux.setResponses([
			calls(["note", { action: "delete", id: cat ?? "" }]),
			recorded(requests, fauxAssistantMessage("删了")),
		]);
		await ask(other, "猫的事忘掉吧");
		const attachedDir = join(dataDir, "memory", "attached");
		for (const name of await readdir(attachedDir)) {
			expect(await readFile(join(attachedDir, name), "utf8")).not.toContain("豆豆");
		}
		faux.setResponses([recorded(requests, fauxAssistantMessage("好的"))]);
		await ask(daily, "还有别的吗");
		expect(userTexts(requests.at(-1) ?? [])[0]).toBe("猫叫什么");

		// 开发者手工删掉狗的那条。
		await writeGlobal(dataDir, []);
		faux.setResponses([recorded(requests, fauxAssistantMessage("好的"))]);
		await ask(other, "再问一句");
		expect(userTexts(requests.at(-1) ?? [])[0]).toBe("狗叫什么");
		for (const name of await readdir(attachedDir)) {
			expect(await readFile(join(attachedDir, name), "utf8")).not.toContain("旺财");
		}
	});

	it("B-5 以前就有的消息不附；原始对话里没有附上的文字；附上记录每条用户消息一行，没找到的也记", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		const daily = server.daily;
		await writeGlobal(dataDir, ["用户的车险 2027-03-15 到期"]);
		faux.setResponses([fauxAssistantMessage("好的"), fauxAssistantMessage("好的")]);
		await ask(daily, "车险快到期了");
		await ask(daily, "今天天气不错");
		// 去掉附上记录，当作这两条是 B-5 上线以前的消息。
		await rm(join(dataDir, "memory", "attached"), { recursive: true });
		await server.close();

		const restarted = await start(dataDir);
		const requests: (readonly Message[])[] = [];
		restarted.faux.setResponses([recorded(requests, fauxAssistantMessage("好的"))]);
		await ask(restarted.server.daily, "车险到期前要准备什么");
		const texts = userTexts(requests[0] ?? []);
		expect(texts.slice(0, 2)).toEqual(["车险快到期了", "今天天气不错"]);
		expect(attachedLines(texts[2] ?? "")).toHaveLength(1);

		const stored = (await entries(restarted.server.daily)).filter((entry) => entry.kind === "pi.user");
		expect(JSON.stringify(stored)).not.toContain(ATTACH_HEADER);
		const lines = (await readFile(join(dataDir, "memory", "attached", `${daily.id}.jsonl`), "utf8"))
			.trim()
			.split("\n");
		expect(lines).toHaveLength(1);
		const record = JSON.parse(lines[0] ?? "{}") as { entryId: number; notes: { id: string }[] };
		expect(record.entryId).toBe((await userEntryIds(restarted.server.daily)).at(-1));
		expect(record.notes).toHaveLength(1);
	});

	it("带图片的消息：在最后加一段文字", () => {
		const message: UserMessage = {
			role: "user",
			content: [
				{ type: "text", text: "看看这张图" },
				{ type: "image", data: "AAAA", mimeType: "image/png" },
			],
			timestamp: 0,
		};
		const notes = [{ id: "n1", content: "用户的猫叫豆豆", meta: "（n1，全局，手写）" }];
		expect(withAttached(message, notes).content).toEqual([
			{ type: "text", text: "看看这张图" },
			{ type: "image", data: "AAAA", mimeType: "image/png" },
			{ type: "text", text: `${ATTACH_HEADER}\n- 用户的猫叫豆豆（n1，全局，手写）` },
		]);
		expect(withAttached({ ...message, content: "文字" }, notes).content).toBe(
			`文字\n\n${ATTACH_HEADER}\n- 用户的猫叫豆豆（n1，全局，手写）`,
		);
		expect(withAttached(message, [])).toBe(message);
	});
});

describe("删掉的笔记不再随附上记录发出（阶段 B 全仓审阅第 3 项）", () => {
	/** 启动后端，让“猫叫什么”附上全局笔记“用户的猫叫豆豆”，再关掉。返回对话编号、那条消息的条目编号、笔记编号和记录文件。 */
	async function attachedThenClosed(dataDir: string) {
		const { server, faux } = await start(dataDir);
		await writeGlobal(dataDir, ["用户的猫叫豆豆", "用户的高铁票习惯买靠窗"]);
		faux.setResponses([fauxAssistantMessage("好的")]);
		await ask(server.daily, "猫叫什么");
		const rootId = server.daily.id;
		const [cat] = await userEntryIds(server.daily);
		const [attached] = await server.memory.attachedNotes(rootId, [cat ?? 0]);
		expect(attached?.notes).toMatchObject([{ content: "用户的猫叫豆豆" }]);
		await server.close();
		const records = join(dataDir, "memory", "attached", `${rootId}.jsonl`);
		expect(await readFile(records, "utf8")).toContain("豆豆");
		return { rootId, cat: cat ?? 0, noteId: attached?.notes[0]?.id ?? "", records };
	}

	/** 另问一句，返回这次请求里第一条用户消息（“猫叫什么”那条）的文字。 */
	async function firstMessageOnNextAsk(started: Awaited<ReturnType<typeof start>>, text: string): Promise<string> {
		const requests: (readonly Message[])[] = [];
		started.faux.setResponses([recorded(requests, fauxAssistantMessage("好的"))]);
		await ask(started.server.daily, text);
		return userTexts(requests[0] ?? [])[0] ?? "";
	}

	it("后端停着时手工删掉笔记、索引又重建了：重启以后旧消息不再带它，记录里清掉", async () => {
		const dataDir = await tempDataDir();
		const { rootId, cat, records } = await attachedThenClosed(dataDir);
		await writeGlobal(dataDir, ["用户的高铁票习惯买靠窗"]);
		await rm(join(dataDir, "memory", "index.db"));

		const second = await start(dataDir);
		expect(await firstMessageOnNextAsk(second, "今天星期几")).toBe("猫叫什么");
		expect(await readFile(records, "utf8")).not.toContain("豆豆");
		expect(await second.server.memory.attachedNotes(rootId, [cat])).toEqual([]);
	});

	it("删笔记时某个对话的记录读不了：删除照常完成，记录能读以后第一次用到就清掉", async () => {
		const dataDir = await tempDataDir();
		const { rootId, cat, noteId, records } = await attachedThenClosed(dataDir);
		const second = await start(dataDir);
		// 让这一次读失败：把记录文件临时换成同名的文件夹，删完再换回来。
		const aside = join(dataDir, "memory", "attached-aside.jsonl");
		await rename(records, aside);
		await mkdir(records);
		expect((await second.server.memory.deleteNote(noteId)).content).toBe("用户的猫叫豆豆");
		await rm(records, { recursive: true });
		await rename(aside, records);
		expect(second.logs.some((line) => line.startsWith(`读不了附上记录 ${records}`))).toBe(true);
		expect(await readFile(records, "utf8")).toContain("豆豆");

		expect(await second.server.memory.attachedNotes(rootId, [cat])).toEqual([]);
		expect(await readFile(records, "utf8")).not.toContain("豆豆");
		expect(await firstMessageOnNextAsk(second, "今天星期几")).toBe("猫叫什么");
	});

	it("有笔记文件读不了、不能确认是不是删了：这一次不发，记录不动；文件修好以后照原样附上", async () => {
		const dataDir = await tempDataDir();
		const { records } = await attachedThenClosed(dataDir);
		const path = join(dataDir, "memory", "global.md");
		const good = await readFile(path);
		await writeFile(path, Buffer.concat([good, Buffer.from([0xd3, 0xc3, 0x0a])]));

		const second = await start(dataDir);
		expect(await firstMessageOnNextAsk(second, "今天星期几")).toBe("猫叫什么");
		expect(await readFile(records, "utf8")).toContain("豆豆");

		await writeFile(path, good);
		expect(attachedLines(await firstMessageOnNextAsk(second, "明天星期几"))).toEqual([
			expect.stringContaining("用户的猫叫豆豆"),
		]);
	});
});

describe("附上记录的请求和推送", () => {
	it("attachedNotes 只列附上了笔记的条目；附上以后正在看这个对话的连接收到 notes.attached，没在看的收不到；删了以后收到空的", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		const daily = server.daily;
		await writeGlobal(dataDir, ["用户的猫叫豆豆"]);
		const watching = await connect(server.port, server.token);
		const idle = await connect(server.port, server.token);
		okValue(await watching.request({ type: "watch", conversationId: daily.id }));
		faux.setResponses([fauxAssistantMessage("好的"), fauxAssistantMessage("好的")]);
		await ask(daily, "猫叫什么");
		await ask(daily, "今天天气不错");
		const [cat, weather] = await userEntryIds(daily);

		const push = await watching.waitFor(() =>
			watching.messages.find((message) => message.type === "notes.attached" && message.entryId === cat),
		);
		expect(push).toMatchObject({ conversationId: daily.id, notes: [{ content: "用户的猫叫豆豆" }] });
		const noteId = push.type === "notes.attached" ? (push.notes[0]?.id ?? "") : "";
		expect(idle.messages.some((message) => message.type === "notes.attached")).toBe(false);

		const answer = okValue<{ items: unknown[] }>(
			await idle.request({
				type: "attachedNotes",
				conversationId: daily.id,
				entryIds: [cat ?? 0, weather ?? 0, 999_999],
			}),
		);
		expect(answer).toEqual({ items: [{ entryId: cat, notes: [{ id: noteId, content: "用户的猫叫豆豆" }] }] });
		const missing = await idle.request({ type: "attachedNotes", conversationId: 999_999, entryIds: [1] });
		expect(missing).toMatchObject({ ok: false, error: { code: "not_found" } });
		const tooMany = await idle.request({
			type: "attachedNotes",
			conversationId: daily.id,
			entryIds: Array.from({ length: 201 }, (_, n) => n + 1),
		});
		expect(tooMany).toMatchObject({ ok: false, error: { code: "bad_request" } });

		faux.setResponses([calls(["note", { action: "delete", id: noteId }]), fauxAssistantMessage("删了")]);
		await ask(daily, "忘掉猫");
		await watching.waitFor(() =>
			watching.messages.find(
				(message) => message.type === "notes.attached" && message.entryId === cat && message.notes.length === 0,
			),
		);
		expect(
			okValue(await idle.request({ type: "attachedNotes", conversationId: daily.id, entryIds: [cat ?? 0] })),
		).toEqual({ items: [] });
	});
});
