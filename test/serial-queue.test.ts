// 排队执行（src/shared/serial-queue.ts）：一件做完再做下一件，失败不挡后面的，idle() 等到排着的都结束。
import { describe, expect, it } from "vitest";
import { SerialQueue } from "../src/shared/serial-queue.ts";

/** 一个可以从外面放行的 Promise。 */
function gate(): { promise: Promise<void>; open: () => void } {
	let open = () => {};
	const promise = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { promise, open };
}

describe("SerialQueue", () => {
	it("后排的要等前面的做完才开始，各自拿到自己的结果", async () => {
		const queue = new SerialQueue();
		const first = gate();
		const seen: string[] = [];
		const a = queue.run(async () => {
			seen.push("a 开始");
			await first.promise;
			seen.push("a 结束");
			return 1;
		});
		const b = queue.run(async () => {
			seen.push("b 开始");
			return 2;
		});
		// 让排着的微任务都跑一轮：a 已经开始，b 还没有。
		await new Promise((resolve) => setImmediate(resolve));
		expect(seen).toEqual(["a 开始"]);
		first.open();
		expect(await Promise.all([a, b])).toEqual([1, 2]);
		expect(seen).toEqual(["a 开始", "a 结束", "b 开始"]);
	});

	it("前一件失败时，失败抛给它自己的调用方，后面的照常做", async () => {
		const queue = new SerialQueue();
		const failed = queue.run(async () => {
			throw new Error("写不进去");
		});
		const next = queue.run(async () => "照常");
		await expect(failed).rejects.toThrow("写不进去");
		expect(await next).toBe("照常");
	});

	it("idle() 等到调用时排着的都结束，有失败的也不抛；空队马上完成", async () => {
		const queue = new SerialQueue();
		await queue.idle();
		const hold = gate();
		let done = false;
		const failed = queue.run(async () => {
			await hold.promise;
			done = true;
			throw new Error("最后一件失败");
		});
		failed.catch(() => {});
		const idle = queue.idle().then(() => done);
		hold.open();
		expect(await idle).toBe(true);
	});
});
