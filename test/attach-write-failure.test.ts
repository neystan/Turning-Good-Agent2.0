// 单独一个文件：这里把 node:fs/promises 的 rename 换成可以控制失败的版本（只对附上记录失败），不影响其他测试文件。
// 阶段 B 全仓审阅第 3 项：删笔记时写不了某个对话的附上记录，删除照常完成，删掉的笔记也不再发给模型。
import { readFile, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { fauxAssistantMessage, type Message } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { ask, start, tempDataDir, userEntryIds } from "./fixtures/memory-server.ts";

/** 打开时，改名替换 memory/attached/ 里的文件失败（模拟磁盘一时写不了）。用 EIO：Windows 上不会重试。 */
const failRename = vi.hoisted(() => ({ enabled: false }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		rename: async (...args: Parameters<typeof actual.rename>) => {
			if (failRename.enabled && String(args[1]).includes(`${sep}attached${sep}`)) {
				throw Object.assign(new Error("模拟的改名失败"), { code: "EIO" });
			}
			return actual.rename(...args);
		},
	};
});

/** 一次请求里第一条用户消息的文字。 */
function firstUserText(messages: readonly Message[]): string {
	const content = messages.find((message) => message.role === "user")?.content;
	return typeof content === "string" ? content : "";
}

it("删笔记时写不了附上记录：删除照常完成，这条笔记不再发给模型；能写以后记录里清掉", async () => {
	const dataDir = await tempDataDir();
	const { server, faux, logs } = await start(dataDir);
	await writeFile(join(dataDir, "memory", "global.md"), "# 全局笔记\n\n- 用户的猫叫豆豆\n");
	const requests: (readonly Message[])[] = [];
	const answer = (context: { messages: readonly Message[] }) => {
		requests.push(context.messages);
		return fauxAssistantMessage("好的");
	};
	faux.setResponses([answer, answer, answer]);
	await ask(server.daily, "猫叫什么");
	expect(firstUserText(requests[0] ?? [])).toContain("用户的猫叫豆豆");
	const [cat] = await userEntryIds(server.daily);
	const [attached] = await server.memory.attachedNotes(server.daily.id, [cat ?? 0]);
	const records = join(dataDir, "memory", "attached", `${server.daily.id}.jsonl`);

	failRename.enabled = true;
	try {
		expect((await server.memory.deleteNote(attached?.notes[0]?.id ?? "")).content).toBe("用户的猫叫豆豆");
		expect(logs).toContain(`写不了附上记录 ${records}（EIO），没能清掉删掉的笔记`);
		expect(await readFile(records, "utf8")).toContain("豆豆");
		await ask(server.daily, "今天星期几");
		expect(firstUserText(requests[1] ?? [])).not.toContain("豆豆");
		expect(await server.memory.attachedNotes(server.daily.id, [cat ?? 0])).toEqual([]);
		expect(await readFile(records, "utf8")).toContain("豆豆");
	} finally {
		failRename.enabled = false;
	}

	await ask(server.daily, "明天星期几");
	expect(firstUserText(requests[2] ?? [])).not.toContain("豆豆");
	expect(await readFile(records, "utf8")).not.toContain("豆豆");
});
