// 测试用：Harness 的假时钟（阶段文档 B-6 的 6.8）。now 返回一个变量；setTimer 记下回调和到期时间，测试拨钟时调用到期的。
// pi-durable 没有现成的假时钟，只要求同时换掉 now 和 setTimer（README"Sleeping and Waking Up"）。
import { setImmediate as nextTurn } from "node:timers/promises";
import type { Clock } from "../../src/server/harness.ts";

type Timer = { readonly at: number; readonly callback: () => void };

/** 让出事件循环若干次，让 pi-durable 处理完定时器回调引出的工作。 */
async function settle(times = 20): Promise<void> {
	for (let i = 0; i < times; i++) await nextTurn();
}

/** 一个只在测试拨钟时才走的时钟。 */
export class FakeClock {
	#now: number;
	readonly #timers = new Set<Timer>();
	/** 交给 startServer 的 clock。 */
	readonly options: Clock;

	/** start 是开始的时刻（毫秒）。 */
	constructor(start: number) {
		this.#now = start;
		this.options = {
			now: () => this.#now,
			setTimer: (callback, delayMs, { background }) => {
				// 只用来释放内存的后台定时器可以拒绝（pi-durable 允许），它改在以后的提交时释放。
				if (background) return undefined;
				const timer = { at: this.#now + Math.max(0, delayMs), callback };
				this.#timers.add(timer);
				// 挂上时就已经到期的，和真的定时器一样在事件循环的下一轮调用，不等测试拨钟。
				if (delayMs <= 0) setImmediate(() => this.#fire(timer));
				return () => {
					this.#timers.delete(timer);
				};
			},
		};
	}

	/** 调用一个还挂着的定时器（已经撤掉或调用过的不再调用）。 */
	#fire(timer: Timer): void {
		if (this.#timers.delete(timer)) timer.callback();
	}

	/** 现在的时刻。 */
	get now(): number {
		return this.#now;
	}

	/**
	 * 拨到 time（不往回拨），按到期的先后调用到期的定时器；回调里又挂上、也已经到期的，一并调用。
	 * 只调用回调，不等它引出的工作做完：测试自己等要看的结果。
	 */
	async advanceTo(time: number): Promise<void> {
		this.#now = Math.max(this.#now, time);
		for (;;) {
			const due = [...this.#timers].filter((timer) => timer.at <= this.#now).sort((a, b) => a.at - b.at);
			if (due.length === 0) return;
			for (const timer of due) this.#fire(timer);
			await settle();
		}
	}

	/** 不调用回调，直接把钟拨到 time：模拟后端停机期间时间过去了（停机时挂着的定时器都随 Harness 关闭撤掉了）。 */
	jumpTo(time: number): void {
		this.#timers.clear();
		this.#now = Math.max(this.#now, time);
	}
}
