// 网页工具的正文提取：用 linkedom 解析 HTML，Readability 找出正文，Turndown 转成 Markdown（阶段文档 A-5 的 5.6）。
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";

/** 提取出的正文：标题（没有时为 undefined）、Markdown，以及正文文字去掉首尾空白后的字符数，用来判断是不是太短。 */
export type Article = {
	readonly title: string | undefined;
	readonly markdown: string;
	readonly textLength: number;
};

/** Turndown：标题用 #，代码块用围栏，列表符号用 -；去掉 script、style、noscript，以及 src 以 data: 开头的内嵌图片。 */
const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" });
turndown.remove(["script", "style", "noscript"]);
turndown.addRule("dropDataImages", {
	filter: (node) => node.nodeName === "IMG" && (node.getAttribute("src") ?? "").trim().startsWith("data:"),
	replacement: () => "",
});

/**
 * 从 HTML 里提取正文，转成 Markdown。url 是最终网址：页面没有 <base href> 时在 <head> 开头插入一个，
 * 页面自己的 <base> 是相对地址时按 url 补成绝对地址。linkedom 解析出的文档没有网址，这样 Readability 才会把正文里的
 * 相对链接补成绝对地址。Readability 认不出正文时（比如只有脚本的页面）返回 undefined。
 * 标题取 Readability 给的标题，没有时取 <title>，都没有时为 undefined。
 */
export function extractArticle(html: string, url: string): Article | undefined {
	const document = parseDocument(html);
	const base = document.querySelector("base[href]");
	if (base === null) {
		const inserted = document.createElement("base");
		inserted.setAttribute("href", url);
		(document.head ?? document.documentElement).prepend(inserted);
	} else {
		base.setAttribute("href", absolute(base.getAttribute("href") ?? "", url));
	}
	const pageTitle = document.querySelector("title")?.textContent ?? "";
	const article = new Readability(document).parse();
	if (article === null) return undefined;
	const title = (article.title ?? "").trim() || pageTitle.trim() || undefined;
	return {
		title,
		markdown: turndown.turndown(article.content ?? ""),
		textLength: (article.textContent ?? "").trim().length,
	};
}

/**
 * 用 linkedom 解析 HTML。HTML5 允许省略 <html>、<head>、<body>，浏览器会自动补上，linkedom 不会：
 * - 一个元素也没有时（空页面、只有注释或 doctype、没有标签的文字），解析出的文档没有根元素，读 body 就抛错；
 * - 有元素、但 body 是空的时，正文落不进 body。
 * 这两种情况都把整段放进 <body> 再解析一次。先看根元素，再读 body。这时 <title> 也在 body 里，所以标题用选择器找。
 */
function parseDocument(html: string) {
	const { document } = parseHTML(html);
	if (document.documentElement !== null && document.body !== null && document.body.childNodes.length > 0) {
		return document;
	}
	return parseHTML(`<!doctype html><html><head></head><body>${html}</body></html>`).document;
}

/** 把 href 按 url 补成绝对地址；href 不是合法的网址时用 url。 */
function absolute(href: string, url: string): string {
	try {
		return new URL(href, url).href;
	} catch {
		return url;
	}
}
