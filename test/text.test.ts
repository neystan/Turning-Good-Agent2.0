// 处理文字的小函数（src/shared/text.ts）：合并空白、按码点数字数、截到固定长度。
import { describe, expect, it } from "vitest";
import { charCount, clip, collapseSpaces } from "../src/shared/text.ts";

describe("collapseSpaces", () => {
	it("换行、回车、制表符和连续的空格都合成一个空格，首尾的空白去掉", () => {
		expect(collapseSpaces("  只管机票\n  这一件\t\r\n周三  去 ")).toBe("只管机票 这一件 周三 去");
		expect(collapseSpaces("  第一行\n第二行\t\t第三行　 ")).toBe("第一行 第二行 第三行");
	});

	it("全角空格和 Unicode 的行分隔符也算空白；只有空白时得到空字符串", () => {
		expect(collapseSpaces("成都　出差 周三")).toBe("成都 出差 周三");
		expect(collapseSpaces(" \n\t ")).toBe("");
	});
});

describe("charCount", () => {
	it("按码点数：一个汉字、一个字母、一个表情都算一个", () => {
		expect(charCount("")).toBe(0);
		expect(charCount("车险abc")).toBe(5);
		expect(charCount("好😀")).toBe(2);
		expect(charCount("😀车险 a")).toBe(5);
	});
});

describe("clip", () => {
	it("正好到上限时原样保留，多一个才截断，末尾加…；按码点算，表情不从中间截开", () => {
		expect(clip("字".repeat(200), 200)).toBe("字".repeat(200));
		expect(clip("字".repeat(201), 200)).toBe(`${"字".repeat(200)}…`);
		expect(clip("好😀吗", 2)).toBe("好😀…");
		expect(clip("", 3)).toBe("");
	});
});
