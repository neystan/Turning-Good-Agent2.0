// 查有没有被中止（src/shared/abort.ts 的 checkAborted）。
import { describe, expect, it } from "vitest";
import { checkAborted } from "../src/shared/abort.ts";

describe("checkAborted", () => {
	it("已经触发时抛出中文的报错已中止，不用 AbortSignal 自带的英文报错", () => {
		const controller = new AbortController();
		controller.abort();
		expect(() => checkAborted(controller.signal)).toThrow(new Error("已中止"));
	});

	it("没有 signal、或者还没触发时什么都不做", () => {
		expect(() => checkAborted(undefined)).not.toThrow();
		expect(() => checkAborted(new AbortController().signal)).not.toThrow();
	});
});
