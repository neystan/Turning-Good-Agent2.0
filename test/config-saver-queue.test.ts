// 写回排队：换掉 writeAtomically，让第一次写入慢一些，检查后一次写回在前一次写完以后才开始。
// 几次写回同时开始时，完成的顺序碰巧也对，分辨不出排没排队，所以这样测。用 vi.mock 换掉模块，单独一个文件，不影响其他测试。
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { conversationSaver } from "../src/cli/config.ts";

/** 每次写入开始和写完时记一笔，按发生的顺序。 */
const events = vi.hoisted((): string[] => []);

vi.mock("../src/shared/atomic-write.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/shared/atomic-write.ts")>();
	return {
		...actual,
		/** 记下开始和写完；写当前对话 41 时先等 200 毫秒，让它比后面的写回慢。 */
		writeAtomically: async (path: string, content: string) => {
			const id = (JSON.parse(content) as { currentConversation: number }).currentConversation;
			events.push(`开始 ${id}`);
			if (id === 41) await new Promise((resolve) => setTimeout(resolve, 200));
			await actual.writeAtomically(path, content);
			events.push(`写完 ${id}`);
		},
	};
});

let dir: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "tga-saver-"));
	events.length = 0;
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

it("几次写回排队：前一次写完，后一次才开始；第一次写得慢，文件里最后留下的仍是最新的当前对话", async () => {
	const path = join(dir, "config.json");
	// 虚构的令牌。
	const config = { server: "ws://127.0.0.1:7420", token: "test-token-queue", currentConversation: 1 };
	await writeFile(path, JSON.stringify(config));
	const saver = conversationSaver(path);
	await Promise.all([saver.save(41), saver.save(42), saver.save(43)]);
	expect(events).toEqual(["开始 41", "写完 41", "开始 42", "写完 42", "开始 43", "写完 43"]);
	expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ ...config, currentConversation: 43 });
});
