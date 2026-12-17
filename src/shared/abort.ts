// 查有没有被中止：工具和后台任务在写之前、下载模型和提取网页正文在开始之前各查一次。只用 JavaScript 自带的 AbortSignal，
// server/ 和 cli/ 都可以引入。

/**
 * signal 已经触发时抛出"已中止"；没有 signal 或者还没触发时什么都不做。这句报错给模型和日志看，所以写中文：
 * AbortSignal 自带的 throwIfAborted() 抛的是 signal.reason（默认是英文的 AbortError），不用它。
 */
export function checkAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw new Error("已中止");
}
