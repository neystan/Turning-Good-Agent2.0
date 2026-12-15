// 记笔记（note）和找记忆（recall）经过后端的测试：假模型调用工具，再看笔记文件、结果和全文索引。
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, type Message } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { minuteText } from "../src/server/memory/notes.ts";
import { MEMORY_SECTION } from "../src/server/memory/tools.ts";
import * as textFile from "../src/server/text-file.ts";
import {
	ask,
	calls,
	newConversation,
	noteFile,
	results,
	start,
	tempDataDir,
	userEntryIds,
} from "./fixtures/memory-server.ts";

const ctx = BACKGROUND_CONTEXT;
const systemZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

/** 来源行里的时间在 before 和 after 之间（按系统时区、到分钟）。 */
function expectTimeBetween(time: string, before: number, after: number): void {
	expect(time >= minuteText(before, systemZone) && time <= minuteText(after, systemZone)).toBe(true);
}

/** 来源行"记"的一项：编号、对话、条目、时间。 */
const RECORDED = /^ {2}〔(n\d+)｜记：对话 (\d+) · 条目 (\d+) · (\d{4}-\d{2}-\d{2} \d{2}:\d{2})〕$/;

describe("记笔记：note", () => {
	it("记一条：全局的写进 global.md，本对话的写进 conversations/<编号>.md；来源是正在回答的那条用户消息；换行合并", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		const daily = server.daily;
		faux.setResponses([
			calls(
				[
					"note",
					{ action: "add", scope: "global", content: " 用户的车险 2027-03-15 到期，\n打算换一家保险公司。" },
				],
				["note", { action: "add", scope: "conversation", content: "车险报价：A 公司 4200 元，B 公司 3900 元。" }],
			),
			fauxAssistantMessage("记下了"),
		]);
		const before = Date.now();
		await ask(daily, "我的车险明年 3 月 15 日到期，想换一家。A 公司报价 4200，B 公司 3900。");
		const after = Date.now();
		const [userEntry] = await userEntryIds(daily);

		const [added, conversationNote] = await results(daily);
		const globalId = added?.details?.id as string;
		const ownId = conversationNote?.details?.id as string;
		expect(added).toEqual({
			toolName: "note",
			isError: false,
			text: `记下了 ${globalId}（全局）。`,
			details: {
				action: "add",
				id: globalId,
				scope: "global",
				content: "用户的车险 2027-03-15 到期， 打算换一家保险公司。",
			},
		});
		expect(conversationNote).toEqual({
			toolName: "note",
			isError: false,
			text: `记下了 ${ownId}（本对话）。`,
			details: { action: "add", id: ownId, scope: daily.id, content: "车险报价：A 公司 4200 元，B 公司 3900 元。" },
		});

		const global = (await noteFile(dataDir, "global.md"))?.split("\n") ?? [];
		expect(global.slice(0, 3)).toEqual(["# 全局笔记", "", "- 用户的车险 2027-03-15 到期， 打算换一家保险公司。"]);
		const [, id, conversation, entry, time = ""] = RECORDED.exec(global[3] ?? "") ?? [];
		expect([id, Number(conversation), Number(entry)]).toEqual([globalId, daily.id, userEntry]);
		expectTimeBetween(time, before, after);
		expect(global.slice(4)).toEqual([""]);

		const own = (await noteFile(dataDir, `conversations/${daily.id}.md`))?.split("\n") ?? [];
		expect(own.slice(0, 3)).toEqual([
			`# 对话 ${daily.id} 的笔记`,
			"",
			"- 车险报价：A 公司 4200 元，B 公司 3900 元。",
		]);
		expect(RECORDED.exec(own[3] ?? "")?.[1]).toBe(ownId);
		// 编号是任务编号，两次调用不同。
		expect(globalId).toMatch(/^n\d+$/);
		expect(ownId).not.toBe(globalId);
		if (process.platform !== "win32") {
			expect((await stat(join(dataDir, "memory", "global.md"))).mode & 0o777).toBe(0o600);
			expect((await stat(join(dataDir, "memory"))).mode & 0o777).toBe(0o700);
		}
	});

	it("同一范围里内容完全相同（空白合并以后比）的不再记；记好以后列出同一范围里相似的旧笔记", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		await writeFile(
			join(dataDir, "memory", "global.md"),
			"# 全局笔记\n\n- 用户的车险是在 A 公司买的\n- 用户每天早上 7 点跑步\n",
		);
		faux.setResponses([
			calls(["note", { action: "add", scope: "global", content: "用户的车险 2027-03-15 到期" }]),
			calls(["note", { action: "add", scope: "global", content: "用户的车险  2027-03-15\n到期" }]),
			calls(["note", { action: "add", scope: "conversation", content: "用户的车险 2027-03-15 到期" }]),
			fauxAssistantMessage("好的"),
		]);
		await ask(server.daily, "车险的事记一下");
		const [first, again, own] = await results(server.daily);
		const id = first?.details?.id as string;
		const handwritten = /^- 用户的车险是在 A 公司买的（(h[0-9a-f]{8})，全局，手写）$/;
		const lines = first?.text.split("\n") ?? [];
		expect(lines.slice(0, 2)).toEqual([
			`记下了 ${id}（全局）。`,
			"这几条可能说的是同一件事；是的话，把旧的改掉或删掉；不是就不用理会，也不用告诉用户：",
		]);
		expect(lines[2]).toMatch(handwritten);
		// 跑步那条一个词也没对上，不列。
		expect(lines).toHaveLength(3);
		expect(again).toMatchObject({
			isError: false,
			text: `全局的笔记里已经有内容完全相同的 ${id}，没有再记。`,
			details: { action: "add", id, scope: "global", duplicate: true },
		});
		// 别的范围里有一样的不算重复。
		expect(own?.text).toMatch(/^记下了 n\d+（本对话）。$/);
		expect((await noteFile(dataDir, "global.md"))?.match(/用户的车险 2027-03-15 到期/g)).toHaveLength(1);
	});

	it("编号已经被别的笔记占用（数据库换回更早的备份以后任务号重用）：报错、不写文件，原来那条搜得到、删得对", async () => {
		const dataDir = await tempDataDir();
		const { server } = await start(dataDir);
		const { memory, daily } = server;
		const writer = { conversationId: daily.id, entryId: 12, time: 1_765_600_000_000 };
		await memory.addNote("global", "银杏采购定在周三", "n16", writer);
		const before = await noteFile(dataDir, "global.md");

		const taken = "编号 n16 已经有一条别的笔记，这次没有记；再调用一次 note 重新记";
		await expect(memory.addNote("global", "百合交付定在周五", "n16", writer)).rejects.toThrow(taken);
		await expect(memory.addNote(daily.id, "百合交付定在周五", "n16", writer)).rejects.toThrow(taken);
		expect(await noteFile(dataDir, "global.md")).toBe(before);
		expect(await noteFile(dataDir, `conversations/${daily.id}.md`)).toBeUndefined();
		expect(await memory.searchNotes("百合", undefined, 5)).toEqual([]);

		// 同一次调用重做（内容一样）仍按重复处理，不报错。
		expect(await memory.addNote("global", "银杏采购定在周三", "n16", writer)).toMatchObject({ kind: "duplicate" });
		// 换一个编号就能记；删 n16 只删原来那条。
		await memory.addNote("global", "百合交付定在周五", "n17", writer);
		expect((await memory.deleteNote("n16")).content).toBe("银杏采购定在周三");
		expect(await memory.searchNotes("百合", undefined, 5)).toMatchObject([{ id: "n17" }]);
	});

	it("改一条：原地改写，来源加一项改（这次回答的那条用户消息）；结果写上改之前的；内容一样时不写文件", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		const daily = server.daily;
		faux.setResponses([
			calls(["note", { action: "add", scope: "global", content: "用户打算换一家保险公司" }]),
			fauxAssistantMessage("记下了"),
		]);
		await ask(daily, "我打算换保险公司");
		const id = (await results(daily))[0]?.details?.id as string;

		faux.setResponses([
			calls(["note", { action: "edit", id, content: "用户 2027-03-01 决定换到 B 公司" }]),
			calls(["note", { action: "edit", id: ` ${id} `, content: "用户 2027-03-01 决定换到 B 公司" }]),
			fauxAssistantMessage("改好了"),
		]);
		await ask(daily, "就选 B 公司了");
		const users = await userEntryIds(daily);
		const [, edited, unchanged] = await results(daily);
		expect(edited).toEqual({
			toolName: "note",
			isError: false,
			text: `改了 ${id}（全局）。改之前是：用户打算换一家保险公司`,
			details: {
				action: "edit",
				id,
				scope: "global",
				content: "用户 2027-03-01 决定换到 B 公司",
				previous: "用户打算换一家保险公司",
			},
		});
		expect(unchanged).toMatchObject({
			text: `${id} 的内容和原来一样，没有改。`,
			details: { action: "edit", id, unchanged: true },
		});
		const lines = (await noteFile(dataDir, "global.md"))?.split("\n") ?? [];
		expect(lines[2]).toBe("- 用户 2027-03-01 决定换到 B 公司");
		expect(lines[3]).toMatch(
			new RegExp(
				`^ {2}〔${id}｜记：对话 ${daily.id} · 条目 ${users[0]} · [^｜]+｜改：对话 ${daily.id} · 条目 ${users[1]} · [^｜]+〕$`,
			),
		);
	});

	it("删一条：去掉它的两行，结果写上删掉的内容；编号找不到时报错", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		const daily = server.daily;
		faux.setResponses([
			calls(
				["note", { action: "add", scope: "conversation", content: "装修预算 15 万" }],
				["note", { action: "add", scope: "conversation", content: "瓷砖选了 800×800 的" }],
			),
			fauxAssistantMessage("记下了"),
		]);
		await ask(daily, "装修的事记一下");
		const [budget, tiles] = (await results(daily)).map((result) => result.details?.id as string);

		faux.setResponses([
			calls(["note", { action: "delete", id: budget }]),
			calls(
				["note", { action: "delete", id: budget }],
				["note", { action: "edit", id: "n999999", content: "随便" }],
			),
			fauxAssistantMessage("删了"),
		]);
		await ask(daily, "预算的事忘掉吧");
		const [, , deleted, again, missing] = await results(daily);
		expect(deleted).toEqual({
			toolName: "note",
			isError: false,
			text: `删了 ${budget}（本对话）。删掉的内容是：装修预算 15 万`,
			details: { action: "delete", id: budget, scope: daily.id, content: "装修预算 15 万" },
		});
		expect(again).toMatchObject({ isError: true });
		expect(again?.text).toContain(`找不到笔记 ${budget}，可能已经删了；用 recall 搜一下`);
		expect(missing?.text).toContain("找不到笔记 n999999，可能已经删了；用 recall 搜一下");
		const file = await noteFile(dataDir, `conversations/${daily.id}.md`);
		expect(file).not.toContain("装修预算");
		expect(file).toContain(`- 瓷砖选了 800×800 的\n  〔${tiles}｜`);
	});

	it("参数配错、内容是空的、太长时报错并说明；文件不变", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		faux.setResponses([
			calls(
				["note", { action: "add", content: "缺范围" }],
				["note", { action: "edit", id: "n1" }],
				["note", { action: "delete" }],
				["note", { action: "add", scope: "global", content: " \n\t " }],
				["note", { action: "add", scope: "global", content: "字".repeat(501) }],
				["note", { action: "forget", id: "n1" }],
			),
			fauxAssistantMessage("都错了"),
		]);
		await ask(server.daily, "随便记点什么");
		const texts = (await results(server.daily)).map((result) => [result.isError, result.text]);
		expect(texts.every(([isError]) => isError === true)).toBe(true);
		expect(texts[0]?.[1]).toContain(
			"记一条（add）要给 scope 和 content：scope 填 global（所有对话共用）或 conversation（只在本对话），content 填笔记的内容",
		);
		expect(texts[1]?.[1]).toContain("改一条（edit）要给 id 和 content");
		expect(texts[2]?.[1]).toContain("删一条（delete）要给 id");
		expect(texts[3]?.[1]).toContain("笔记的内容是空的");
		expect(texts[4]?.[1]).toContain("一条笔记最多 500 个字，这条有 501 个；拆成几条，一条记一件事");
		// 参数定义里没有的动作，pi-durable 检查参数时就拒绝了。
		expect(texts[5]?.[1]).toContain("action");
		expect(await noteFile(dataDir, "global.md")).toBeUndefined();
	});

	it("回答中途插进来的消息：来源的条目编号是插进来的那条", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		const daily = server.daily;
		faux.setResponses([
			async () => {
				// 这时正在回答第一句，插进来的这句要等这一轮工具执行完才放进对话。
				await daily.submit({ type: "input", content: "插一句：报价也记一下", whenBusy: "steer" }, ctx);
				return calls(["recall", { action: "search_notes", query: "报价" }]);
			},
			calls(["note", { action: "add", scope: "conversation", content: "B 公司报价 3900 元" }]),
			fauxAssistantMessage("记下了"),
		]);
		await ask(daily, "车险快到期了");
		const users = await userEntryIds(daily);
		expect(users).toHaveLength(2);
		const lines = (await noteFile(dataDir, `conversations/${daily.id}.md`))?.split("\n") ?? [];
		expect(Number(RECORDED.exec(lines[3] ?? "")?.[3])).toBe(users[1]);
	});

	it("手工写的文件带 BOM、用 \\r\\n 换行：记一条以后照样保留", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		const bom = String.fromCharCode(0xfeff);
		const path = join(dataDir, "memory", "global.md");
		await writeFile(path, `${bom}# 全局笔记\r\n\r\n- 用户住在杭州\r\n`);
		faux.setResponses([
			calls(["note", { action: "add", scope: "global", content: "用户在学日语" }]),
			fauxAssistantMessage("记下了"),
		]);
		await ask(server.daily, "记一下");
		const text = await readFile(path, "utf8");
		expect(text).toMatch(
			new RegExp(
				`^${bom}# 全局笔记\\r\\n\\r\\n- 用户住在杭州\\r\\n- 用户在学日语\\r\\n {2}〔n\\d+｜[^\\r\\n]+〕\\r\\n$`,
			),
		);
	});

	it("两个对话同时记全局笔记：排队写，两条都在", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		const other = await newConversation(server);
		// 两个对话的请求都到了才一起回答，两次调用几乎同时执行。
		let arrived = 0;
		const both = Promise.withResolvers<void>();
		const noteCall = (content: string) => async () => {
			arrived++;
			if (arrived === 2) both.resolve();
			await both.promise;
			return calls(["note", { action: "add", scope: "global", content }]);
		};
		faux.setResponses([
			noteCall("第一条：用户住在杭州"),
			noteCall("第二条：用户在学日语"),
			fauxAssistantMessage("好的"),
			fauxAssistantMessage("好的"),
		]);
		await Promise.all([ask(server.daily, "记一下"), ask(other, "也记一下")]);
		const file = await noteFile(dataDir, "global.md");
		expect(file).toContain("- 第一条：用户住在杭州\n");
		expect(file).toContain("- 第二条：用户在学日语\n");
	});

	it("手工改过的文件：改的内容、删掉的、加上的手写笔记，下一次用到时就按新的；模型改手写的补上来源行", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		const daily = server.daily;
		faux.setResponses([
			calls(
				["note", { action: "add", scope: "global", content: "用户的猫叫豆豆" }],
				["note", { action: "add", scope: "global", content: "用户的狗叫旺财" }],
			),
			fauxAssistantMessage("记下了"),
		]);
		await ask(daily, "记一下宠物");
		const [cat, dog] = (await results(daily)).map((result) => result.details?.id as string);
		const path = join(dataDir, "memory", "global.md");
		const original = (await readFile(path, "utf8")).split("\n");
		// 改猫的名字，删掉狗那两行，加一条手写的。
		const edited = [...original.slice(0, 2), "- 用户的猫叫咪咪", original[3], "- 用户对花生过敏", ""].join("\n");
		await writeFile(path, edited);

		faux.setResponses([
			calls(
				["recall", { action: "search_notes", query: "咪咪" }],
				["recall", { action: "search_notes", query: "旺财" }],
				["recall", { action: "search_notes", query: "花生" }],
			),
			fauxAssistantMessage("查完了"),
		]);
		await ask(daily, "查一下");
		const [, , mimi, wangcai, peanut] = await results(daily);
		expect(mimi?.text).toBe(
			`找到 1 条笔记：\n- 用户的猫叫咪咪（${cat}，全局，记于 ${dateOf(original[3])}，对话 ${daily.id} 条目 ${(await userEntryIds(daily))[0]}）`,
		);
		expect(wangcai?.text).toBe("没有找到相关的笔记；换几个词再试，或者用 search_history 搜对话原文");
		const handwritten = /^找到 1 条笔记：\n- 用户对花生过敏（(h[0-9a-f]{8})，全局，手写）$/.exec(
			peanut?.text ?? "",
		)?.[1];
		expect(dog).toBeDefined();
		if (handwritten === undefined) throw new Error("没搜到手写的笔记");

		faux.setResponses([
			calls(["note", { action: "edit", id: handwritten, content: "用户对花生和芒果过敏" }]),
			fauxAssistantMessage("改好了"),
		]);
		await ask(daily, "还对芒果过敏");
		const users = await userEntryIds(daily);
		const lines = (await readFile(path, "utf8")).split("\n");
		expect(lines[4]).toBe("- 用户对花生和芒果过敏");
		expect(lines[5]).toMatch(
			new RegExp(`^ {2}〔${handwritten}｜手写｜改：对话 ${daily.id} · 条目 ${users.at(-1)} · [^｜]+〕$`),
		);
	});
});

/** 来源行里"记"的日期。 */
function dateOf(sourceLine: string | undefined): string {
	return RECORDED.exec(sourceLine ?? "")?.[4]?.slice(0, 10) ?? "";
}

describe("找记忆：recall 的搜笔记", () => {
	it("范围：默认全部；global；conversation 默认本对话、可以指定对话；别的对话的写对话编号；最多 limit 条", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		const daily = server.daily;
		const other = await newConversation(server);
		faux.setResponses([
			calls(
				["note", { action: "add", scope: "global", content: "用户的车险 2027-03-15 到期" }],
				["note", { action: "add", scope: "conversation", content: "车险报价：B 公司 3900 元" }],
			),
			fauxAssistantMessage("记下了"),
			calls(["note", { action: "add", scope: "conversation", content: "车险要不要加玻璃险还没定" }]),
			fauxAssistantMessage("记下了"),
		]);
		await ask(daily, "车险");
		await ask(other, "车险的玻璃险");
		const [global, own] = (await results(daily)).map((result) => result.details?.id as string);
		const [elsewhere] = (await results(other)).map((result) => result.details?.id as string);

		faux.setResponses([
			calls(
				["recall", { action: "search_notes", query: "车险" }],
				["recall", { action: "search_notes", query: "车险", scope: "global" }],
				["recall", { action: "search_notes", query: "车险", scope: "conversation" }],
				["recall", { action: "search_notes", query: "车险", scope: "conversation", conversationId: other.id }],
				["recall", { action: "search_notes", query: "车险", limit: 1 }],
				["recall", { action: "search_notes", query: "  " }],
			),
			fauxAssistantMessage("查完了"),
		]);
		await ask(daily, "车险的事都有哪些");
		const found = (await results(daily)).slice(2);
		const idsIn = (text: string | undefined) => [...(text ?? "").matchAll(/（([nh][0-9a-f]+)，/g)].map((m) => m[1]);
		expect(found[0]?.text.split("\n")[0]).toBe("找到 3 条笔记：");
		expect(new Set(idsIn(found[0]?.text))).toEqual(new Set([global, own, elsewhere]));
		expect(found[0]?.text).toContain(`（${own}，本对话，记于 `);
		expect(found[0]?.text).toContain(`（${elsewhere}，对话 ${other.id}，记于 `);
		expect(found[0]?.text).toContain(`（${global}，全局，记于 `);
		expect(found[0]?.details).toEqual({ action: "search_notes", query: "车险", count: 3 });
		expect(idsIn(found[1]?.text)).toEqual([global]);
		expect(idsIn(found[2]?.text)).toEqual([own]);
		expect(idsIn(found[3]?.text)).toEqual([elsewhere]);
		expect(idsIn(found[4]?.text)).toHaveLength(1);
		expect(found[5]).toMatchObject({ isError: true });
		expect(found[5]?.text).toContain("搜笔记（search_notes）要给 query：几个关键词，用空格隔开");
	});

	it("切出来的词一条也查不到时按字面再查：单个的字也找得到，按命中几段排序", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		await writeFile(
			join(dataDir, "memory", "global.md"),
			"# 全局笔记\n\n- 用户养了一只猫\n- 猫和狗每年 4 月打疫苗\n- 用户在学 C 语言\n",
		);
		faux.setResponses([
			calls(
				["recall", { action: "search_notes", query: "猫 狗" }],
				["recall", { action: "search_notes", query: "C" }],
				["recall", { action: "search_notes", query: "鹦鹉" }],
			),
			fauxAssistantMessage("查完了"),
		]);
		await ask(server.daily, "家里的宠物");
		const [pets, language, none] = await results(server.daily);
		expect(pets?.text.split("\n").map((line) => line.replace(/（.+）$/, ""))).toEqual([
			"找到 2 条笔记：",
			"- 猫和狗每年 4 月打疫苗",
			"- 用户养了一只猫",
		]);
		expect(language?.text).toMatch(/^找到 1 条笔记：\n- 用户在学 C 语言（h[0-9a-f]{8}，全局，手写）$/);
		expect(none?.text).toBe("没有找到相关的笔记；换几个词再试，或者用 search_history 搜对话原文");
		expect(none?.details).toEqual({ action: "search_notes", query: "鹦鹉", count: 0 });
	});

	it("limit 超过 20 时按 20", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		const notes = Array.from({ length: 25 }, (_, n) => `- 火锅店候选第 ${n + 1} 家\n`).join("");
		await writeFile(join(dataDir, "memory", "global.md"), `# 全局笔记\n\n${notes}`);
		faux.setResponses([
			calls(["recall", { action: "search_notes", query: "火锅", limit: 100 }]),
			fauxAssistantMessage("查完了"),
		]);
		await ask(server.daily, "火锅店");
		const [found] = await results(server.daily);
		expect(found?.text.split("\n")[0]).toBe("找到 20 条笔记：");
		expect(found?.details).toEqual({ action: "search_notes", query: "火锅", count: 20 });
	});
});

describe("启动", () => {
	it("删掉 memory/ 和它下面 conversations/、attached/ 里上次没写完的临时文件，别的文件不动", async () => {
		const dataDir = await tempDataDir();
		const memory = join(dataDir, "memory");
		await mkdir(join(memory, "conversations"), { recursive: true });
		await mkdir(join(memory, "attached"), { recursive: true });
		const uuid = "0b8c2f1e-1234-4abc-8def-0123456789ab";
		const leftovers = [
			join(memory, `global.md.${uuid}.tmp`),
			join(memory, "conversations", `12.md.${uuid}.tmp`),
			join(memory, "attached", `12.jsonl.${uuid}.tmp`),
		];
		for (const path of leftovers) await writeFile(path, "没写完");
		const kept = join(memory, "conversations", "12.md");
		await writeFile(kept, "# 对话 12 的笔记\n\n- 留着\n");
		await start(dataDir);
		for (const path of leftovers) expect(existsSync(path)).toBe(false);
		expect(existsSync(kept)).toBe(true);
	});
});

describe("全文索引经过后端", () => {
	it("删掉或改坏 index.db 以后重启，照样搜得到；后端停着时手工删掉的笔记，重启以后搜不到", async () => {
		const dataDir = await tempDataDir();
		const first = await start(dataDir);
		first.faux.setResponses([
			calls(
				["note", { action: "add", scope: "global", content: "用户常去的火锅店在城东" }],
				["note", { action: "add", scope: "global", content: "用户的高铁票习惯买靠窗" }],
			),
			fauxAssistantMessage("记下了"),
		]);
		await ask(first.server.daily, "记一下");
		await first.server.close();
		const indexPath = join(dataDir, "memory", "index.db");

		/** 重启后端，搜一次 query，返回结果的文字和后端日志。 */
		async function searchAfterRestart(query: string): Promise<{ text: string; logs: string[] }> {
			const started = await start(dataDir);
			started.faux.setResponses([
				calls(["recall", { action: "search_notes", query }]),
				fauxAssistantMessage("查完了"),
			]);
			await ask(started.server.daily, `搜 ${query}`);
			const text = (await results(started.server.daily)).at(-1)?.text ?? "";
			await started.server.close();
			return { text, logs: started.logs };
		}

		await rm(indexPath);
		expect((await searchAfterRestart("火锅")).text).toContain("- 用户常去的火锅店在城东（");

		await writeFile(indexPath, "坏掉的索引".repeat(100));
		const broken = await searchAfterRestart("高铁");
		expect(broken.text).toContain("- 用户的高铁票习惯买靠窗（");
		expect(broken.logs).toContain(`全文索引 ${indexPath} 读不了（file is not a database），删掉重建`);

		const path = join(dataDir, "memory", "global.md");
		const lines = (await readFile(path, "utf8")).split("\n");
		await writeFile(path, [...lines.slice(0, 2), ...lines.slice(4)].join("\n"));
		expect((await searchAfterRestart("火锅")).text).toBe(
			"没有找到相关的笔记；换几个词再试，或者用 search_history 搜对话原文",
		);
	});

	it("读不了的笔记文件（不是合法的 UTF-8）：日志记一行，搜不到它的笔记，往里记的报错，文件不变", async () => {
		const dataDir = await tempDataDir();
		const { server, faux, logs } = await start(dataDir);
		const path = join(dataDir, "memory", "global.md");
		const bytes = Buffer.concat([Buffer.from("- 火锅店在城东\n"), Buffer.from([0xd3, 0xc3, 0x0a])]);
		await writeFile(path, bytes);
		faux.setResponses([
			calls(
				["recall", { action: "search_notes", query: "火锅" }],
				["note", { action: "add", scope: "global", content: "高铁票买靠窗" }],
			),
			fauxAssistantMessage("好的"),
		]);
		await ask(server.daily, "火锅");
		const [search, add] = await results(server.daily);
		expect(search?.text).toBe("没有找到相关的笔记；换几个词再试，或者用 search_history 搜对话原文");
		expect(add?.isError).toBe(true);
		expect(add?.text).toContain("读不了笔记文件 memory/global.md（ERR_ENCODING_INVALID_ENCODED_DATA），先修好它");
		expect(logs.some((line) => line.startsWith(`读不了笔记文件 ${path}`))).toBe(true);
		expect(await readFile(path)).toEqual(bytes);
	});
});

describe("笔记文件一时读不了（阶段 B 全仓审阅第 10 项）", () => {
	it("读错误只出一次、文件没变：下一次用到就恢复，不用重启；一直读不了的每次重读，同一个原因只记一行日志", async () => {
		const dataDir = await tempDataDir();
		const { server, logs } = await start(dataDir);
		const { memory } = server;
		const path = join(dataDir, "memory", "global.md");
		await writeFile(path, "# 全局笔记\n\n- 用户常去的火锅店在城东\n");
		const real = textFile.readRawText;
		const spy = vi.spyOn(textFile, "readRawText").mockImplementation(async (target) => {
			if (target !== path) return real(target);
			spy.mockRestore();
			throw Object.assign(new Error("模拟的读错误"), { code: "EIO" });
		});
		expect(await memory.searchNotes("火锅", undefined, 5)).toEqual([]);
		expect(await memory.searchNotes("火锅", undefined, 5)).toMatchObject([{ content: "用户常去的火锅店在城东" }]);
		const failures = () => logs.filter((line) => line.startsWith(`读不了笔记文件 ${path}`));
		expect(failures()).toEqual([`读不了笔记文件 ${path}（EIO），先不用它的笔记`]);

		// 一直读不了：每次用到都重读，日志不重复；修好以后马上能用。
		const good = await readFile(path);
		await writeFile(path, Buffer.concat([good, Buffer.from([0xd3, 0xc3, 0x0a])]));
		for (const _ of [1, 2, 3]) expect(await memory.searchNotes("火锅", undefined, 5)).toEqual([]);
		expect(failures()).toHaveLength(2);
		await writeFile(path, good);
		expect(await memory.searchNotes("火锅", undefined, 5)).toHaveLength(1);
	});
});

describe("系统提示", () => {
	it("片段 memory 的全文，排在 tga_md 后面、environment 和 skills 前面", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		await writeFile(join(dataDir, "TGA.md"), "## 用户\n称呼：小林\n");
		const requests: (readonly Message[])[] = [];
		faux.setResponses([
			(context: { messages: readonly Message[] }) => {
				requests.push(context.messages);
				return fauxAssistantMessage("好的");
			},
		]);
		await ask(server.daily, "你好");
		const system = requests[0]?.find((message) => message.role === "system");
		const sections = system?.role === "system" ? (system.sections ?? {}) : {};
		expect(Object.keys(sections)).toEqual(["tga_md", "memory", "environment", "skills"]);
		expect(sections.memory).toBe(`<memory>\n${MEMORY_SECTION}\n</memory>`);
		expect(sections.memory).toContain("先用 recall 搜笔记，必要时再搜历史对话");
		expect(sections.memory).toContain("未经搜索，不要声称没有记录、用户没有提过或自己不记得");
		expect(MEMORY_SECTION).toContain('开头一行是"（以下是根据这句话自动找到的笔记……）"，那不是用户说的话。');
	});
});
