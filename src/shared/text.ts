// 处理文字的小函数：合并空白、按码点数字数、截到固定长度。只用 JavaScript 自带的功能，server/ 和 cli/ 都可以引入。
// 要放进一行的文字（标题、备注、摘要）先经 collapseSpaces()：换行留在里面的话，按行认文字的地方会认错。

/** 连续的空白（包括换行、制表符）合成一个空格，去掉首尾空白。 */
export function collapseSpaces(text: string): string {
	return text.replace(/\s+/gu, " ").trim();
}

/** 字数，按 Unicode 码点数：一个汉字、一个字母、一个表情都算一个。 */
export function charCount(text: string): number {
	return [...text].length;
}

/** text 超过 max 个字符时，只留前 max 个，末尾加"…"。按码点算，不把 emoji 从中间截开。 */
export function clip(text: string, max: number): string {
	const chars = [...text];
	return chars.length <= max ? text : `${chars.slice(0, max).join("")}…`;
}
