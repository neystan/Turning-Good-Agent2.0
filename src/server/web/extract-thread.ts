// 正文提取的线程入口：web-fetch.ts 的线程池在单独的线程里加载这个文件，每个任务调用一次默认导出的函数。
// 提取同步执行，嵌套很深的网页要十几秒，放在主线程上会让所有对话停住，所以放到单独的线程里（DECISIONS 2026-12-08）。
import { type Article, extractArticle } from "./extract.ts";

/** 交给线程的任务：解码后的 HTML 和最终网址。 */
export type ExtractTask = { readonly html: string; readonly url: string };

/** 线程池对每个任务调用它：提取正文，结果经结构化克隆传回主线程；抛出的异常也传回去，由主线程记日志。 */
export default function extract({ html, url }: ExtractTask): Article | undefined {
	return extractArticle(html, url);
}
