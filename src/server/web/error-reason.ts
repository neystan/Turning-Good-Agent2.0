// 网页工具出错说明里的原因：从网络错误里取出能看懂的一句。web_fetch 的下载和 web_search 共用。

/**
 * 错误的原因。一个主机名对应几个地址、都连不上时，Node 报的是没有 message 的 AggregateError，
 * 每个地址的原因在它的 errors 里，这时列出每个地址的原因，用"、"隔开（出错说明的外层已经用"；"分段）。
 * 其他错误取 message。
 */
export function errorReason(error: unknown): string {
	if (error instanceof AggregateError) return error.errors.map((item) => errorReason(item)).join("、");
	return error instanceof Error ? error.message : String(error);
}
