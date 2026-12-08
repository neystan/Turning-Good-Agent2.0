// 网页工具共用：把来自网站或 Exa 的文字截到固定长度。标题和远端给的出错说明都不限长，原样放进结果的话可能是一大段原文。

/** text 超过 max 个字符时，只留前 max 个，末尾加"…"。按码点算，不把 emoji 从中间截开。 */
export function clip(text: string, max: number): string {
	const chars = [...text];
	return chars.length <= max ? text : `${chars.slice(0, max).join("")}…`;
}
