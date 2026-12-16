// 搜对话和看前后文（阶段文档 B-5 的 6.3、6.5）：搜对话结果里原文片段的截法；经过后端，假模型调用 recall，看结果；
// 对话的索引在后台怎么补，删掉或改坏以后怎么重建。
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import type { Conversation } from "@earendil-works/pi-durable";
import { describe, expect, it, vi } from "vitest";
import { snippet } from "../src/server/memory/history.ts";
import { minuteText } from "../src/server/memory/notes.ts";
import { dispatchContent } from "../src/server/router/dispatch.ts";
import { WorkerDoc } from "../src/server/router/worker.ts";
import { ask, calls, entries, newConversation, results, start, tempDataDir } from "./fixtures/memory-server.ts";

const systemZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

/** 搜对话一条也没找到时的结果。 */
const NOTHING = "没有找到相关的消息；换几个词再试，或者用 search_notes 搜笔记";

/** 对话里的一条消息条目（用户消息或回答）：编号、种类、时间（按系统时区写到分钟）。 */
type Item = { readonly id: number; readonly kind: string; readonly when: string };

/** 对话里的消息条目（用户消息和回答），按顺序。 */
async function messageEntries(conversation: Conversation): Promise<Item[]> {
	return (await entries(conversation)).flatMap((entry) => {
		const message = entry.model?.[0];
		if (entry.kind !== "pi.user" && entry.kind !== "pi.assistant") return [];
		if (message?.role !== "user" && message?.role !== "assistant") return [];
		return [{ id: entry.id, kind: entry.kind, when: minuteText(message.timestamp, systemZone) }];
	});
}

/** 结果文字里出现的条目编号，按出现的顺序。 */
function entryIdsIn(text: string | undefined): number[] {
	return [...(text ?? "").matchAll(/条目 (\d+)/g)].map((match) => Number(match[1]));
}

describe("搜对话结果里的原文片段", () => {
	it("短的原样给出，换行和连续的空白换成一个空格", () => {
		expect(snippet("第一行\n\n第二行  结尾 ", ["第二"])).toBe("第一行 第二行 结尾");
	});

	it("长的从第一个命中的词往前留一点，截出 length 个字，前后删掉了的加省略号；不分英文大小写", () => {
		const content = `${"甲".repeat(500)}车险快到期了${"乙".repeat(500)}`;
		expect(snippet(content, ["到期", "车险"], 100)).toBe(`…${"甲".repeat(20)}车险快到期了${"乙".repeat(74)}…`);
		const english = `${"x".repeat(50)} DeepSeek is here ${"y".repeat(50)}`;
		expect(snippet(english, ["deepseek"], 20)).toBe("…xxx DeepSeek is here…");
	});

	it("一个词也找不到时从开头截；命中的词靠近结尾时截最后 length 个字；按码点数", () => {
		expect(snippet("😀".repeat(150), ["没有"], 100)).toBe(`${"😀".repeat(100)}…`);
		expect(snippet(`${"甲".repeat(300)}车险`, ["车险"], 100)).toBe(`…${"甲".repeat(98)}车险`);
		const emoji = `${"😀".repeat(200)}车险${"乙".repeat(200)}`;
		expect(snippet(emoji, ["车险"], 100)).toBe(`…${"😀".repeat(20)}车险${"乙".repeat(78)}…`);
	});
});

describe("找记忆：recall 的搜对话", () => {
	it("只搜得到用户和 TGA 说的话：思考、工具调用、工具结果、系统提示、附上的笔记里的词搜不到；结果的格式", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		await writeFile(join(dataDir, "TGA.md"), "## 用户\n住在珊瑚礁旁边\n");
		await writeFile(join(dataDir, "memory", "global.md"), "# 全局笔记\n\n- 用户的钥匙扣是琥珀色的\n");
		const daily = server.daily;
		const question = "我的钥匙扣是什么颜色？明天去紫金山";
		const requests: (readonly Message[])[] = [];
		faux.setResponses([
			(context: { messages: readonly Message[] }) => {
				requests.push(context.messages);
				return fauxAssistantMessage(
					[
						fauxThinking("先想想玛瑙山"),
						fauxText("我查一下"),
						fauxToolCall("recall", { action: "search_notes", query: "钥匙扣 琥珀色" }),
					],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("钥匙扣在银杏大道的家里"),
		]);
		await ask(daily, question);
		// 这几个词在请求里确实出现过：系统提示里、附上的笔记里；工具结果里也有。
		expect(JSON.stringify(requests[0])).toContain("珊瑚礁");
		expect(JSON.stringify(requests[0])).toContain("琥珀色");
		expect((await results(daily))[0]?.text).toContain("琥珀色");
		const [asked, , answered] = await messageEntries(daily);

		const other = await newConversation(server);
		faux.setResponses([
			calls(
				["recall", { action: "search_history", query: "紫金山" }],
				["recall", { action: "search_history", query: "银杏大道" }],
				["recall", { action: "search_history", query: "琥珀色" }],
				["recall", { action: "search_history", query: "玛瑙山" }],
				["recall", { action: "search_history", query: "珊瑚礁" }],
			),
			fauxAssistantMessage("查完了"),
		]);
		await ask(other, "以前说过什么");
		const [user, answer, ...none] = await results(other);
		expect(user).toEqual({
			toolName: "recall",
			isError: false,
			text: `找到 1 条消息：\n1. 对话 ${daily.id}「日常」· 条目 ${asked?.id} · ${asked?.when} · 用户：${question}`,
			details: { action: "search_history", query: "紫金山", count: 1 },
		});
		expect(answer?.text).toBe(
			`找到 1 条消息：\n1. 对话 ${daily.id}「日常」· 条目 ${answered?.id} · ${answered?.when} · TGA：钥匙扣在银杏大道的家里`,
		);
		expect(none.map((result) => result.text)).toEqual([NOTHING, NOTHING, NOTHING]);
		expect(none[0]?.details).toEqual({ action: "search_history", query: "琥珀色", count: 0 });
	});

	it("压缩摘要里的词搜不到", async () => {
		const dataDir = await tempDataDir();
		// 和 attach.test.ts 一样：上下文窗口 3 万时，几条 1 万 token 的消息就会触发压缩。
		const { server, faux } = await start(dataDir, { contextWindow: 30_000 });
		faux.setResponses(
			Array.from({ length: 20 }, () => (context: { messages: readonly Message[] }) => {
				const first = context.messages[0];
				const summary =
					first?.role === "system" &&
					typeof first.content === "string" &&
					first.content.startsWith("You are a context summarization assistant");
				return fauxAssistantMessage(summary ? "摘要：用户提到了翡翠湖。" : "收到");
			}),
		);
		const daily = server.daily;
		const long = "这是一条很长的消息。".repeat(4200);
		for (let turn = 1; turn <= 6; turn++) {
			if ((await entries(daily)).some((entry) => entry.kind === "pi.compaction")) break;
			await ask(daily, `第 ${turn} 条：${long}`);
		}
		const compaction = (await entries(daily)).find((entry) => entry.kind === "pi.compaction");
		expect(JSON.stringify(compaction)).toContain("翡翠湖");
		faux.setResponses([
			calls(["recall", { action: "search_history", query: "翡翠湖" }]),
			fauxAssistantMessage("查完了"),
		]);
		await ask(daily, "查一下");
		expect((await results(daily)).at(-1)?.text).toBe(NOTHING);
	}, 60_000);

	it("切出来的词查不到时按字面再查；本对话正在回答的这一问和它以后的不返回；可以只搜一个对话；最多 limit 条", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		const daily = server.daily;
		const other = await newConversation(server);
		faux.setResponses([fauxAssistantMessage("好的，猫叫豆豆"), fauxAssistantMessage("记得买猫粮")]);
		await ask(daily, "家里的猫叫豆豆");
		await ask(other, "猫粮快吃完了");
		const [rootUser, rootAnswer] = await messageEntries(daily);
		const [otherUser, otherAnswer] = await messageEntries(other);

		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxText("我搜一下豆豆和猫"),
					fauxToolCall("recall", { action: "search_history", query: "猫" }),
					fauxToolCall("recall", { action: "search_history", query: "豆豆" }),
					fauxToolCall("recall", { action: "search_history", query: "猫", conversationId: other.id }),
					fauxToolCall("recall", { action: "search_history", query: "猫", limit: 1 }),
					fauxToolCall("recall", { action: "search_history", query: "  " }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("查完了"),
		]);
		await ask(daily, "豆豆是谁，猫的事");
		const [cat, beans, onlyOther, one, empty] = await results(daily);
		// 单个的字切不出词，按字面查：一样多的新的在前。这一问和"我搜一下豆豆和猫"在本对话里排在后面，不返回。
		expect(cat?.text.split("\n")).toEqual([
			"找到 4 条消息：",
			`1. 对话 ${other.id}「猫粮快吃完了」· 条目 ${otherAnswer?.id} · ${otherAnswer?.when} · TGA：记得买猫粮`,
			`2. 对话 ${other.id}「猫粮快吃完了」· 条目 ${otherUser?.id} · ${otherUser?.when} · 用户：猫粮快吃完了`,
			`3. 对话 ${daily.id}「日常」· 条目 ${rootAnswer?.id} · ${rootAnswer?.when} · TGA：好的，猫叫豆豆`,
			`4. 对话 ${daily.id}「日常」· 条目 ${rootUser?.id} · ${rootUser?.when} · 用户：家里的猫叫豆豆`,
		]);
		expect(new Set(entryIdsIn(beans?.text))).toEqual(new Set([rootUser?.id, rootAnswer?.id]));
		expect(entryIdsIn(onlyOther?.text)).toEqual([otherAnswer?.id, otherUser?.id]);
		expect(entryIdsIn(one?.text)).toEqual([otherAnswer?.id]);
		expect(empty?.isError).toBe(true);
		expect(empty?.text).toContain("搜对话（search_history）要给 query：几个关键词，用空格隔开");
	});
});

describe("找记忆：recall 的看前后文", () => {
	it("开头写哪个对话、哪一段；往前往后数的只是用户消息和回答；起点标 ←；每条最多 3000 字；默认前后各 5 条，最多 20 条；编号不对时报错", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		const daily = server.daily;
		faux.setResponses([
			fauxAssistantMessage("回答 1"),
			calls(["recall", { action: "search_notes", query: "第二句" }]),
			fauxAssistantMessage("回答 2"),
			fauxAssistantMessage(
				[fauxText("我查一下"), fauxToolCall("recall", { action: "search_notes", query: "第三句" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("回答 3"),
			fauxAssistantMessage("回答 4"),
			...Array.from({ length: 11 }, (_, n) => fauxAssistantMessage(`回答 ${n + 5}`)),
		]);
		await ask(daily, "第 1 句");
		await ask(daily, "第 2 句");
		await ask(daily, "第 3 句");
		await ask(daily, "长".repeat(3500));
		for (let n = 5; n <= 15; n++) await ask(daily, `第 ${n} 句`);
		const list = await messageEntries(daily);
		expect(list).toHaveLength(32);
		const at = (index: number) => list[index] as Item;
		const toolResult = (await entries(daily)).find((entry) => entry.kind === "pi.tool-result")?.id ?? 0;
		expect(toolResult).toBeGreaterThan(0);

		const other = await newConversation(server);
		faux.setResponses([
			calls(
				["recall", { action: "read_history", entryId: at(2).id, before: 1, after: 3 }],
				["recall", { action: "read_history", entryId: at(6).id, before: 0, after: 0 }],
				["recall", { action: "read_history", entryId: at(8).id, before: 0, after: 1 }],
				["recall", { action: "read_history", entryId: at(5).id }],
				["recall", { action: "read_history", entryId: at(31).id, before: 100, after: 100 }],
				["recall", { action: "read_history", entryId: 999_999 }],
				["recall", { action: "read_history", entryId: toolResult }],
				["recall", { action: "read_history" }],
			),
			fauxAssistantMessage("看完了"),
		]);
		await ask(other, "看看以前的对话");
		const [around, alone, clipped, defaults, widest, missing, notMessage, noEntry] = await results(other);

		expect(around).toEqual({
			toolName: "recall",
			isError: false,
			text: [
				`对话 ${daily.id}「日常」，条目 ${at(1).id} 到 ${at(5).id}：`,
				`[${at(1).when}] TGA（条目 ${at(1).id}）：回答 1`,
				`[${at(2).when}] 用户（条目 ${at(2).id}）：第 2 句 ←`,
				`[${at(3).when}] TGA（条目 ${at(3).id}）调用了 recall（结果略）`,
				`[${at(4).when}] TGA（条目 ${at(4).id}）：回答 2`,
				`[${at(5).when}] 用户（条目 ${at(5).id}）：第 3 句`,
			].join("\n\n"),
			details: {
				action: "read_history",
				entryId: at(2).id,
				conversationId: daily.id,
				from: at(1).id,
				to: at(5).id,
				count: 5,
			},
		});
		expect(alone?.text).toBe(
			`对话 ${daily.id}「日常」，条目 ${at(6).id} 到 ${at(6).id}：\n\n[${at(6).when}] TGA（条目 ${at(6).id}）：我查一下（另外调用了 recall，结果略） ←`,
		);
		expect(clipped?.text.split("\n\n").slice(1)).toEqual([
			`[${at(8).when}] 用户（条目 ${at(8).id}）：${"长".repeat(3000)}……（截断了，后面还有 500 字） ←`,
			`[${at(9).when}] TGA（条目 ${at(9).id}）：回答 4`,
		]);
		expect(defaults?.details).toMatchObject({ from: at(0).id, to: at(10).id, count: 11 });
		expect(widest?.details).toMatchObject({ from: at(11).id, to: at(31).id, count: 21 });
		expect(missing).toMatchObject({ isError: true });
		expect(missing?.text).toContain("找不到条目 999999");
		expect(notMessage?.text).toContain(
			`条目 ${toolResult} 是 pi.tool-result，不是用户消息或回答；给用户消息或回答的条目编号`,
		);
		expect(noEntry?.text).toContain(
			"看前后文（read_history）要给 entryId：一条消息的条目编号，搜对话的结果和笔记的来源里都有",
		);
	});

	it("前后的消息加起来超过 2 万字时，从离起点最远的一头少列，起点那条留着，开头写明少列了几条", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		const daily = server.daily;
		faux.setResponses(Array.from({ length: 8 }, (_, n) => fauxAssistantMessage(`回答 ${n + 1}`)));
		// 8 条用户消息各 4000 字（每条截成 3000 字），加上 8 条短的回答，一共约 2.4 万字。
		for (let n = 1; n <= 8; n++) await ask(daily, `第 ${n} 条：${"长".repeat(4000)}`);
		const list = await messageEntries(daily);
		const startAt = list[8] as Item;

		const other = await newConversation(server);
		faux.setResponses([
			calls(["recall", { action: "read_history", entryId: startAt.id, before: 20, after: 20 }]),
			fauxAssistantMessage("看完了"),
		]);
		await ask(other, "看看以前的对话");
		const [result] = await results(other);
		const [head = "", ...blocks] = result?.text.split("\n\n") ?? [];
		const match =
			/^对话 \d+「.+」，条目 (\d+) 到 (\d+)（加起来太长，前面少列了 (\d+) 条，后面少列了 (\d+) 条；要看就从两头的条目接着看前后文）：$/.exec(
				head,
			);
		const [, from, to, front = "0", back = "0"] = match ?? [];
		expect(match).not.toBeNull();
		expect(Number(front)).toBeGreaterThan(0);
		expect(blocks).toHaveLength(16 - Number(front) - Number(back));
		expect([Number(from), Number(to)]).toEqual([list[Number(front)]?.id, list[15 - Number(back)]?.id]);
		expect(blocks.join("").length).toBeLessThanOrEqual(20_000);
		expect(
			blocks.some(
				(block) =>
					block.startsWith(`[${startAt.when}] 用户（条目 ${startAt.id}）：第 5 条`) && block.endsWith(" ←"),
			),
		).toBe(true);
		expect(result?.details).toMatchObject({ from: Number(from), to: Number(to), count: blocks.length });
	});
});

describe("对话的索引", () => {
	it("后端启动后在后台补，补进了消息时记一行日志；删掉或改坏 index.db 以后重启，照样搜得到", async () => {
		const dataDir = await tempDataDir();
		const first = await start(dataDir);
		first.faux.setResponses([fauxAssistantMessage("加油")]);
		await ask(first.server.daily, "我在学弹吉他");
		await first.server.close();
		const indexPath = join(dataDir, "memory", "index.db");

		/** 重启后端，等后台补完（日志里有那一行），在新对话里搜"吉他"，返回结果的文字和后端日志。 */
		async function searchAfterRestart(): Promise<{ text: string; logs: string[] }> {
			const started = await start(dataDir);
			await vi.waitFor(() => expect(started.logs.some((line) => line.startsWith("对话的索引补好了"))).toBe(true), {
				timeout: 5_000,
			});
			started.faux.setResponses([
				calls(["recall", { action: "search_history", query: "吉他" }]),
				fauxAssistantMessage("查完了"),
			]);
			const other = await newConversation(started.server);
			await ask(other, "以前学过什么乐器");
			const text = (await results(other)).at(-1)?.text ?? "";
			await started.server.close();
			return { text, logs: started.logs };
		}

		// 第一次启动时，后台补索引和上面的提问谁先谁后不一定。删掉 index.db，重启以后从头补，两条消息都收进来。
		await rm(indexPath);
		const again = await searchAfterRestart();
		expect(again.logs).toContainEqual(expect.stringMatching(/^对话的索引补好了：收进 2 条消息，用了 \d+\.\d 秒$/));
		const daily = first.server.daily.id;
		expect(again.text).toMatch(
			new RegExp(`^找到 1 条消息：\\n1\\. 对话 ${daily}「日常」· 条目 \\d+ · .+ · 用户：我在学弹吉他$`),
		);

		await writeFile(indexPath, "坏掉的索引".repeat(100));
		const broken = await searchAfterRestart();
		expect(broken.text).toContain("· 用户：我在学弹吉他");
		expect(broken.logs).toContain(`全文索引 ${indexPath} 读不了（file is not a database），删掉重建`);
	});
});

describe("只认 worker（阶段文档 C-2 的 6.1、6.2）", () => {
	it("Router（#1）的话搜不到；Router 派来的消息只收原话，看前后文也只给原话；Router 的条目照样能按编号看", async () => {
		const { server, faux } = await start(await tempDataDir());
		const { root, harness } = server;
		faux.setResponses([fauxAssistantMessage("好的")]);
		await ask(root, "我在学弹吉他，住在珊瑚礁旁边");
		const [origin] = (await messageEntries(root)).filter((item) => item.kind === "pi.user");
		const worker = await newConversation(server);
		const content = dispatchContent(
			[{ entryId: origin!.id, content: "帮我查吉他课的价格" }],
			{ scope: "只管查价格" },
			{ id: worker.id, title: "吉他" },
		);
		faux.setResponses([fauxAssistantMessage("一节 200 元")]);
		const submission = await worker.submit({ type: "input", requestId: "dispatch:9", content }, BACKGROUND_CONTEXT);
		expect((await submission.wait(BACKGROUND_CONTEXT)).status).toBe("done");
		await worker.waitForIdle(BACKGROUND_CONTEXT);
		const [dispatched] = await messageEntries(worker);
		// 只发了图片的用户消息：看前后文写"（只有图片）"。
		const image = await newConversation(server);
		const imageEntry = await harness.commit(async (tx) => {
			const appended = await tx.appendEntry(image.id, {
				kind: "pi.user",
				model: [
					{
						role: "user",
						content: [{ type: "image", data: "YQ==", mimeType: "image/png" }],
						timestamp: Date.now(),
					},
				],
			});
			return appended.id;
		}, BACKGROUND_CONTEXT);
		const [imageItem] = await messageEntries(image);

		const other = await newConversation(server);
		faux.setResponses([
			calls(
				["recall", { action: "search_history", query: "珊瑚礁" }],
				["recall", { action: "search_history", query: "吉他课 价格" }],
				["recall", { action: "search_history", query: "备注 范围" }],
				["recall", { action: "read_history", entryId: dispatched!.id, before: 0, after: 0 }],
				["recall", { action: "read_history", entryId: origin!.id, before: 0, after: 0 }],
				["recall", { action: "read_history", entryId: imageEntry, before: 0, after: 0 }],
			),
			fauxAssistantMessage("查完了"),
		]);
		await ask(other, "以前说过什么");
		const [router, words, notes, stretch, routerStretch, imageStretch] = await results(other);
		expect(router?.text).toBe(NOTHING);
		expect(words?.text).toBe(
			`找到 1 条消息：\n1. 对话 ${worker.id}「帮我查吉他课的价格」· 条目 ${dispatched!.id} · ${dispatched!.when} · 用户：帮我查吉他课的价格`,
		);
		expect(notes?.text).toBe(NOTHING);
		expect(stretch?.text).toBe(
			`对话 ${worker.id}「帮我查吉他课的价格」，条目 ${dispatched!.id} 到 ${dispatched!.id}：\n\n[${dispatched!.when}] 用户（条目 ${dispatched!.id}）：帮我查吉他课的价格 ←`,
		);
		expect(routerStretch?.text).toContain(`用户（条目 ${origin!.id}）：我在学弹吉他，住在珊瑚礁旁边 ←`);
		expect(imageStretch?.text).toBe(
			`对话 ${image.id}「[图片]」，条目 ${imageEntry} 到 ${imageEntry}：\n\n[${imageItem!.when}] 用户（条目 ${imageEntry}）：（只有图片） ←`,
		);
	});
});

describe("结果里的标题（阶段文档 C-2 的 6.4）", () => {
	it("和 /list 一样：Router 起过标题的用它（现读，改了名就是新的），/new 建的用第一句，#1 是 Router", async () => {
		const { server, faux } = await start(await tempDataDir());
		const { root, harness } = server;
		const named = await newConversation(server);
		await harness.commit(async (tx) => {
			(await tx.doc(WorkerDoc, named.id)).title = "吉他";
		}, BACKGROUND_CONTEXT);
		const plain = await newConversation(server);
		faux.setResponses([fauxAssistantMessage("好的"), fauxAssistantMessage("加油"), fauxAssistantMessage("记下了")]);
		await ask(root, "Router 里说的话");
		await ask(named, "我在学弹吉他");
		await ask(plain, "我在学画水彩");
		const [rootEntry] = (await messageEntries(root)).filter((item) => item.kind === "pi.user");
		const [namedEntry] = await messageEntries(named);

		const other = await newConversation(server);
		faux.setResponses([
			calls(
				["recall", { action: "search_history", query: "吉他 水彩" }],
				["recall", { action: "read_history", entryId: namedEntry!.id, before: 0, after: 0 }],
				["recall", { action: "read_history", entryId: rootEntry!.id, before: 0, after: 0 }],
			),
			fauxAssistantMessage("查完了"),
		]);
		await ask(other, "以前学过什么");
		const [search, namedStretch, routerStretch] = await results(other);
		expect(search?.text).toContain(`对话 ${named.id}「吉他」· 条目 ${namedEntry!.id} ·`);
		expect(search?.text).toContain(`对话 ${plain.id}「我在学画水彩」·`);
		const head = (text: string | undefined) => text?.split("\n")[0];
		expect(head(namedStretch?.text)).toBe(`对话 ${named.id}「吉他」，条目 ${namedEntry!.id} 到 ${namedEntry!.id}：`);
		expect(head(routerStretch?.text)).toBe(`对话 ${root.id}「Router」，条目 ${rootEntry!.id} 到 ${rootEntry!.id}：`);

		// Router 后来给它改了名：索引里存的还是第一句，结果里的标题现读，是新的。
		await harness.commit(async (tx) => {
			(await tx.doc(WorkerDoc, named.id)).title = "乐器";
		}, BACKGROUND_CONTEXT);
		faux.setResponses([
			calls(["recall", { action: "search_history", query: "吉他" }]),
			fauxAssistantMessage("查完了"),
		]);
		await ask(other, "再查一次");
		expect((await results(other)).at(-1)?.text).toContain(`对话 ${named.id}「乐器」· 条目 ${namedEntry!.id} ·`);
	});
});
