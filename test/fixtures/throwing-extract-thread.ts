// 测试用的线程入口：一定抛错，模拟解析库在线程里出了内部错误。web-fetch-thread.test.ts 用测试参数 extractThread 换上它。

/** 线程池对每个任务调用它：直接抛出 RangeError。 */
export default function extract(): never {
	throw new RangeError("解析库内部出错（测试）");
}
