// 记笔记（note）和找记忆（recall）经过后端的测试：假模型调用工具，再看笔记文件、结果和全文索引。
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type FauxProviderHandle, fauxAssistantMessage, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import type { Conversation, EntryRecord } from "@earendil-works/pi-durable";
import { describe, expect, it, onTestFinished } from "vitest";
import { minuteText } from "../src/server/memory/notes.ts";
import { MEMORY_SECTION } from "../src/server/memory/tools.ts";
import { type Server, startServer } from "../src/server/serve.ts";
import { fauxModels } from "./fixtures/faux-models.ts";

const ctx = BACKGROUND_CONTEXT;
const systemZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

/** 新建一个临时数据目录，测试结束时删掉。 */
async function tempDataDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "tga-memory-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
	return dir;
}

type Started = { readonly server: Server; readonly faux: FauxProviderHandle; readonly logs: string[] };

/** 在 dataDir 上用假模型启动后端，测试结束时关掉（已经关过的不再关）。 */
async function start(dataDir: string): Promise<Started> {
	const setup = fauxModels();
	const logs: string[] = [];
	const server = await startServer({ dataDir, port: 0, models: setup, log: (line) => logs.push(line) });
	onTestFinished(() => server.close());
	return { server, faux: setup.faux, logs };
}

/** 新建一个对话（假模型 faux-1）。 */
function newConversation(server: Server): Promise<Conversation> {
	return server.harness.createConversation(
		{ ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-1" } } },
		ctx,
	);
}

/** 发一条消息，等它被回答、对话空闲。 */
async function ask(conversation: Conversation, text: string): Promise<void> {
	const submission = await conversation.submit({ type: "input", content: text }, ctx);
	expect((await submission.wait(ctx)).status).toBe("done");
	await conversation.waitForIdle(ctx);
}

/** 对话的全部条目，按顺序。 */
async function entries(conversation: Conversation): Promise<EntryRecord[]> {
	const page = await conversation.entries({ order: "ascending" }, 1000, undefined, ctx);
	return [...page.items];
}

/** 用户消息的条目编号，按顺序。 */
async function userEntryIds(conversation: Conversation): Promise<number[]> {
	return (await entries(conversation)).filter((entry) => entry.kind === "pi.user").map((entry) => entry.id);
}

type ToolResult = { toolName: string; isError: boolean; text: string; details?: Record<string, unknown> };

/**
 * 工具结果，按模型调用的顺序（同时执行的一轮，结果条目按完成的先后写进对话）：工具名、是否出错、
 * 文字（出错时包括诊断）和 details。
 */
async function results(conversation: Conversation): Promise<ToolResult[]> {
	const all = await entries(conversation);
	const callIds = all.flatMap((entry) => {
		const message = entry.model?.[0];
		if (entry.kind !== "pi.assistant" || message?.role !== "assistant") return [];
		return message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : []));
	});
	const byCall = new Map<string, ToolResult>();
	for (const entry of all) {
		if (entry.kind !== "pi.tool-result") continue;
		const message = entry.model?.[0] as unknown as {
			toolCallId: string;
			toolName: string;
			isError: boolean;
			content: { type: string; text?: string }[];
			details?: Record<string, unknown>;
		};
		byCall.set(message.toolCallId, {
			toolName: message.toolName,
			isError: message.isError,
			text: message.content.map((item) => item.text ?? "").join(""),
			details: message.details,
		});
	}
	return callIds.flatMap((id) => byCall.get(id) ?? []);
}

/** 假模型的一次回答：按顺序调用这些工具。 */
function calls(...list: [string, Parameters<typeof fauxToolCall>[1]][]) {
	return fauxAssistantMessage(
		list.map(([name, args]) => fauxToolCall(name, args)),
		{ stopReason: "toolUse" },
	);
}

/** 笔记文件的内容；不存在时为 undefined。 */
async function noteFile(dataDir: string, name: string): Promise<string | undefined> {
	return readFile(join(dataDir, "memory", name), "utf8").catch(() => undefined);
}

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
		const root = server.root;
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
		await ask(root, "我的车险明年 3 月 15 日到期，想换一家。A 公司报价 4200，B 公司 3900。");
		const after = Date.now();
		const [userEntry] = await userEntryIds(root);

		const [added, conversationNote] = await results(root);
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
			details: { action: "add", id: ownId, scope: root.id, content: "车险报价：A 公司 4200 元，B 公司 3900 元。" },
		});

		const global = (await noteFile(dataDir, "global.md"))?.split("\n") ?? [];
		expect(global.slice(0, 3)).toEqual(["# 全局笔记", "", "- 用户的车险 2027-03-15 到期， 打算换一家保险公司。"]);
		const [, id, conversation, entry, time = ""] = RECORDED.exec(global[3] ?? "") ?? [];
		expect([id, Number(conversation), Number(entry)]).toEqual([globalId, root.id, userEntry]);
		expectTimeBetween(time, before, after);
		expect(global.slice(4)).toEqual([""]);

		const own = (await noteFile(dataDir, `conversations/${root.id}.md`))?.split("\n") ?? [];
		expect(own.slice(0, 3)).toEqual([`# 对话 ${root.id} 的笔记`, "", "- 车险报价：A 公司 4200 元，B 公司 3900 元。"]);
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
		await ask(server.root, "车险的事记一下");
		const [first, again, own] = await results(server.root);
		const id = first?.details?.id as string;
		const handwritten = /^- 用户的车险是在 A 公司买的（(h[0-9a-f]{8})，全局，手写）$/;
		const lines = first?.text.split("\n") ?? [];
		expect(lines.slice(0, 2)).toEqual([
			`记下了 ${id}（全局）。`,
			"这几条可能说的是同一件事；是的话，把旧的改掉或删掉：",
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

	it("改一条：原地改写，来源加一项改（这次回答的那条用户消息）；结果写上改之前的；内容一样时不写文件", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		const root = server.root;
		faux.setResponses([
			calls(["note", { action: "add", scope: "global", content: "用户打算换一家保险公司" }]),
			fauxAssistantMessage("记下了"),
		]);
		await ask(root, "我打算换保险公司");
		const id = (await results(root))[0]?.details?.id as string;

		faux.setResponses([
			calls(["note", { action: "edit", id, content: "用户 2027-03-01 决定换到 B 公司" }]),
			calls(["note", { action: "edit", id: ` ${id} `, content: "用户 2027-03-01 决定换到 B 公司" }]),
			fauxAssistantMessage("改好了"),
		]);
		await ask(root, "就选 B 公司了");
		const users = await userEntryIds(root);
		const [, edited, unchanged] = await results(root);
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
				`^ {2}〔${id}｜记：对话 ${root.id} · 条目 ${users[0]} · [^｜]+｜改：对话 ${root.id} · 条目 ${users[1]} · [^｜]+〕$`,
			),
		);
	});

	it("删一条：去掉它的两行，结果写上删掉的内容；编号找不到时报错", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		const root = server.root;
		faux.setResponses([
			calls(
				["note", { action: "add", scope: "conversation", content: "装修预算 15 万" }],
				["note", { action: "add", scope: "conversation", content: "瓷砖选了 800×800 的" }],
			),
			fauxAssistantMessage("记下了"),
		]);
		await ask(root, "装修的事记一下");
		const [budget, tiles] = (await results(root)).map((result) => result.details?.id as string);

		faux.setResponses([
			calls(["note", { action: "delete", id: budget }]),
			calls(
				["note", { action: "delete", id: budget }],
				["note", { action: "edit", id: "n999999", content: "随便" }],
			),
			fauxAssistantMessage("删了"),
		]);
		await ask(root, "预算的事忘掉吧");
		const [, , deleted, again, missing] = await results(root);
		expect(deleted).toEqual({
			toolName: "note",
			isError: false,
			text: `删了 ${budget}（本对话）。删掉的内容是：装修预算 15 万`,
			details: { action: "delete", id: budget, scope: root.id, content: "装修预算 15 万" },
		});
		expect(again).toMatchObject({ isError: true });
		expect(again?.text).toContain(`找不到笔记 ${budget}，可能已经删了；用 recall 搜一下`);
		expect(missing?.text).toContain("找不到笔记 n999999，可能已经删了；用 recall 搜一下");
		const file = await noteFile(dataDir, `conversations/${root.id}.md`);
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
		await ask(server.root, "随便记点什么");
		const texts = (await results(server.root)).map((result) => [result.isError, result.text]);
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
		const root = server.root;
		faux.setResponses([
			async () => {
				// 这时正在回答第一句，插进来的这句要等这一轮工具执行完才放进对话。
				await root.submit({ type: "input", content: "插一句：报价也记一下", whenBusy: "steer" }, ctx);
				return calls(["recall", { action: "search_notes", query: "报价" }]);
			},
			calls(["note", { action: "add", scope: "conversation", content: "B 公司报价 3900 元" }]),
			fauxAssistantMessage("记下了"),
		]);
		await ask(root, "车险快到期了");
		const users = await userEntryIds(root);
		expect(users).toHaveLength(2);
		const lines = (await noteFile(dataDir, `conversations/${root.id}.md`))?.split("\n") ?? [];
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
		await ask(server.root, "记一下");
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
		await Promise.all([ask(server.root, "记一下"), ask(other, "也记一下")]);
		const file = await noteFile(dataDir, "global.md");
		expect(file).toContain("- 第一条：用户住在杭州\n");
		expect(file).toContain("- 第二条：用户在学日语\n");
	});

	it("手工改过的文件：改的内容、删掉的、加上的手写笔记，下一次用到时就按新的；模型改手写的补上来源行", async () => {
		const dataDir = await tempDataDir();
		const { server, faux } = await start(dataDir);
		const root = server.root;
		faux.setResponses([
			calls(
				["note", { action: "add", scope: "global", content: "用户的猫叫豆豆" }],
				["note", { action: "add", scope: "global", content: "用户的狗叫旺财" }],
			),
			fauxAssistantMessage("记下了"),
		]);
		await ask(root, "记一下宠物");
		const [cat, dog] = (await results(root)).map((result) => result.details?.id as string);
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
		await ask(root, "查一下");
		const [, , mimi, wangcai, peanut] = await results(root);
		expect(mimi?.text).toBe(
			`找到 1 条笔记：\n- 用户的猫叫咪咪（${cat}，全局，记于 ${dateOf(original[3])}，对话 ${root.id} 条目 ${(await userEntryIds(root))[0]}）`,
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
		await ask(root, "还对芒果过敏");
		const users = await userEntryIds(root);
		const lines = (await readFile(path, "utf8")).split("\n");
		expect(lines[4]).toBe("- 用户对花生和芒果过敏");
		expect(lines[5]).toMatch(
			new RegExp(`^ {2}〔${handwritten}｜手写｜改：对话 ${root.id} · 条目 ${users.at(-1)} · [^｜]+〕$`),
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
		const root = server.root;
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
		await ask(root, "车险");
		await ask(other, "车险的玻璃险");
		const [global, own] = (await results(root)).map((result) => result.details?.id as string);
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
		await ask(root, "车险的事都有哪些");
		const found = (await results(root)).slice(2);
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
		await ask(server.root, "家里的宠物");
		const [pets, language, none] = await results(server.root);
		expect(pets?.text.split("\n").map((line) => line.replace(/（.+）$/, ""))).toEqual([
			"找到 2 条笔记：",
			"- 猫和狗每年 4 月打疫苗",
			"- 用户养了一只猫",
		]);
		expect(language?.text).toMatch(/^找到 1 条笔记：\n- 用户在学 C 语言（h[0-9a-f]{8}，全局，手写）$/);
		expect(none?.text).toBe("没有找到相关的笔记；换几个词再试，或者用 search_history 搜对话原文");
		expect(none?.details).toEqual({ action: "search_notes", query: "鹦鹉", count: 0 });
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
		await ask(first.server.root, "记一下");
		await first.server.close();
		const indexPath = join(dataDir, "memory", "index.db");

		/** 重启后端，搜一次 query，返回结果的文字和后端日志。 */
		async function searchAfterRestart(query: string): Promise<{ text: string; logs: string[] }> {
			const started = await start(dataDir);
			started.faux.setResponses([
				calls(["recall", { action: "search_notes", query }]),
				fauxAssistantMessage("查完了"),
			]);
			await ask(started.server.root, `搜 ${query}`);
			const text = (await results(started.server.root)).at(-1)?.text ?? "";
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
		await ask(server.root, "火锅");
		const [search, add] = await results(server.root);
		expect(search?.text).toBe("没有找到相关的笔记；换几个词再试，或者用 search_history 搜对话原文");
		expect(add?.isError).toBe(true);
		expect(add?.text).toContain("读不了笔记文件 memory/global.md（ERR_ENCODING_INVALID_ENCODED_DATA），先修好它");
		expect(logs.some((line) => line.startsWith(`读不了笔记文件 ${path}`))).toBe(true);
		expect(await readFile(path)).toEqual(bytes);
	});
});

describe("系统提示", () => {
	it("片段 memory 的全文，排在 tga_md 后面、environment 前面", async () => {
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
		await ask(server.root, "你好");
		const system = requests[0]?.find((message) => message.role === "system");
		const sections = system?.role === "system" ? (system.sections ?? {}) : {};
		expect(Object.keys(sections)).toEqual(["tga_md", "memory", "environment"]);
		expect(sections.memory).toBe(`<memory>\n${MEMORY_SECTION}\n</memory>`);
		expect(MEMORY_SECTION).toContain('开头一行是"（以下是根据这句话自动找到的笔记……）"，那不是用户说的话。');
	});
});
