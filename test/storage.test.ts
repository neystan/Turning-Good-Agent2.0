// 翻页读到底的助手（src/server/storage.ts 的 scanAll）：不经过后端，用假的"读一页"测；工具结果的一段文字、
// 任务被中止时的收尾用假的 runtime 测。latestUserEntry 由记忆和定时任务的测试经过后端测到（memory.test.ts、schedule.test.ts）。
import type { Cursor, Page } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { commitAborted, scanAll, textOutput } from "../src/server/storage.ts";

/** 把 pages 当成一页一页的存储：游标里记下一页的下标；calls 记每次读用的游标。 */
function fakeScan<T>(pages: readonly (readonly T[])[]) {
	const calls: (Cursor | undefined)[] = [];
	const fetch = async (cursor: Cursor | undefined): Promise<Page<T, Cursor>> => {
		calls.push(cursor);
		const index = cursor === undefined ? 0 : (cursor.page as number);
		const next = index + 1 < pages.length ? { page: index + 1 } : undefined;
		return next === undefined ? { items: pages[index] ?? [] } : { items: pages[index] ?? [], next };
	};
	return { calls, fetch };
}

describe("scanAll", () => {
	it("一页一页读到没有下一页为止，按顺序一条一条交出来；第一页不带游标，之后带上一页给的", async () => {
		const { calls, fetch } = fakeScan([[1, 2], [3], [4, 5]]);
		const seen: number[] = [];
		for await (const item of scanAll(fetch)) seen.push(item);
		expect(seen).toEqual([1, 2, 3, 4, 5]);
		expect(calls).toEqual([undefined, { page: 1 }, { page: 2 }]);
	});

	it("中途找到就停：后面的页不再读", async () => {
		const { calls, fetch } = fakeScan([[1, 2], [3, 4], [5]]);
		let found: number | undefined;
		for await (const item of scanAll(fetch)) {
			if (item === 2) {
				found = item;
				break;
			}
		}
		expect(found).toBe(2);
		expect(calls).toEqual([undefined]);
	});

	it("空的一页不算结束，有下一页就接着读；一条都没有时什么也不交", async () => {
		const { fetch } = fakeScan<number>([[], [7], []]);
		const seen: number[] = [];
		for await (const item of scanAll(fetch)) seen.push(item);
		expect(seen).toEqual([7]);
		const none: number[] = [];
		for await (const item of scanAll(fakeScan<number>([[]]).fetch)) none.push(item);
		expect(none).toEqual([]);
	});

	it("读一页出错时错误原样抛给调用方", async () => {
		const failing = async (): Promise<Page<number, Cursor>> => {
			throw new Error("已中止");
		};
		const read = async () => {
			for await (const _item of scanAll(failing)) {
				// 读不到这里
			}
		};
		await expect(read()).rejects.toThrow("已中止");
	});
});

describe("textOutput", () => {
	it("工具结果的 output：只有一段文字", () => {
		expect(textOutput("已发给 #12《车险》。")).toEqual([{ type: "text", text: "已发给 #12《车险》。" }]);
	});
});

describe("commitAborted", () => {
	it("提交一次，任务以被中止结束；用的是传进来的上下文", async () => {
		const states: unknown[] = [];
		const contexts: unknown[] = [];
		const runtime = {
			commit: async (change: () => unknown, context: unknown) => {
				states.push(change());
				contexts.push(context);
			},
		};
		const context = {};
		await commitAborted(undefined as never, runtime as never, context as never);
		expect(states).toEqual([{ status: "terminal", outcome: { status: "aborted" } }]);
		expect(contexts).toHaveLength(1);
		expect(contexts[0]).toBe(context);
	});
});
