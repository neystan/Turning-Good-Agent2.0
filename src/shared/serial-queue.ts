// 排队执行：一件做完（不管成败）再开始下一件。读出文件再写回、往文件末尾追加这类中间不能插进别的读写的操作用它。
// 只用 JavaScript 自带的 Promise，server/ 和 cli/ 都可以引入。

/** 一条队。每个要互相排队的对象各建一条。 */
export class SerialQueue {
	/** 队尾：最后排进来的那件结束时完成，从不失败。 */
	#tail: Promise<unknown> = Promise.resolve();

	/** 排到队尾：前面的都结束（成功或失败）以后才开始。返回这一件自己的结果，失败照样抛给调用方，不影响后面的。 */
	run<T>(work: () => Promise<T>): Promise<T> {
		const result = this.#tail.then(work);
		this.#tail = result.catch(() => {});
		return result;
	}

	/** 调用时已经排着的都结束时完成，成功或失败都算；之后才排进来的不等。 */
	async idle(): Promise<void> {
		await this.#tail;
	}
}
