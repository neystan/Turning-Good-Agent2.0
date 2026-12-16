// 定时任务的时间（阶段文档 B-6 的 6.2、6.4、6.6）：不经过 Harness 直接测 cron 的检查、下一次的计算、夏令时、时间和晚了多少的写法、
// 开头那行，以及自动附上前去掉开头那行。
// 时区都写明，和运行测试的机器无关。
import { describe, expect, it } from "vitest";
import { withoutHeaderLine } from "../src/server/header-line.ts";
import { userText } from "../src/server/memory/recall.ts";
import { CRON_USAGE, checkCron, lateText, nextRun } from "../src/server/schedule/cron.ts";
import { deliveryText } from "../src/server/schedule/task.ts";
import { dateTimeText, minuteText } from "../src/shared/time-parts.ts";

const SHANGHAI = "Asia/Shanghai";
const BERLIN = "Europe/Berlin";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** 带时差的 ISO 写法转成毫秒。 */
const ms = (iso: string) => Date.parse(iso);

/** 从 after 往后连着算 count 次下一次（每次都从上一次往后找）。 */
function chain(pattern: string, timeZone: string, after: number, count: number): number[] {
	const runs: number[] = [];
	let from = after;
	for (let i = 0; i < count; i++) {
		const next = nextRun(pattern, timeZone, from);
		if (next === undefined) break;
		runs.push(next);
		from = next;
	}
	return runs;
}

describe("检查 cron", () => {
	it("正好 5 段才收：整理成段之间一个空格，算出以后的前几次", () => {
		expect(checkCron("  0   9 * *\t* ", SHANGHAI, ms("2026-12-11T22:30:00+08:00"), 3)).toEqual({
			pattern: "0 9 * * *",
			runs: [ms("2026-12-12T09:00:00+08:00"), ms("2026-12-13T09:00:00+08:00"), ms("2026-12-14T09:00:00+08:00")],
		});
	});

	it("段数不对时出错，写明有几段，附上写法；@daily 这类也按段数拒绝", () => {
		const cases: [string, number][] = [
			["0 9 * *", 4],
			["0 0 9 * * *", 6],
			["0 0 9 * * * 2027", 7],
			["@daily", 1],
			["   ", 0],
		];
		for (const [cron, count] of cases) {
			expect(() => checkCron(cron, SHANGHAI, 0, 1)).toThrow(`有 ${count} 段。${CRON_USAGE}`);
		}
		expect(CRON_USAGE).toBe(
			"cron 要 5 段：分 时 日 月 星期，按用户消息时间标记的那个时区；比如 0 9 * * *（每天 9:00）、0 9 * * 1-5（工作日 9:00）；只一次的把分、时、日、月写死（比如 0 15 12 12 *），recurring 填 false",
		);
	});

	it("croner 认不出的写明原因；以后不会再响的（2 月 30 日）也出错", () => {
		expect(() => checkCron("61 9 * * *", SHANGHAI, 0, 1)).toThrow(
			/^cron「61 9 \* \* \*」写得不对（.*minute.*61.*）。cron 要 5 段/u,
		);
		expect(() => checkCron("0 9 30 2 *", SHANGHAI, ms("2026-12-11T22:30:00+08:00"), 1)).toThrow(
			`cron「0 9 30 2 *」以后不会再响（比如 2 月 30 日这种不存在的日子）。${CRON_USAGE}`,
		);
	});

	it("下一次严格晚于给定时刻：正点算起是下一天，零头的毫秒也一样", () => {
		for (const after of [ms("2026-12-12T09:00:00.000+08:00"), ms("2026-12-12T09:00:00.500+08:00")]) {
			expect(checkCron("0 9 * * *", SHANGHAI, after, 1).runs).toEqual([ms("2026-12-13T09:00:00+08:00")]);
		}
	});

	it("一次性的写死分、时、日、月：没过就是今年，刚过去的算成明年的同一天", () => {
		const now = ms("2026-12-11T22:30:00+08:00");
		expect(checkCron("0 15 12 12 *", SHANGHAI, now, 1).runs).toEqual([ms("2026-12-12T15:00:00+08:00")]);
		expect(checkCron("0 9 1 12 *", SHANGHAI, now, 1).runs).toEqual([ms("2027-12-01T09:00:00+08:00")]);
	});

	it('日和星期同时限定时取"或"；工作日、范围都认', () => {
		// 2026-12-11 是周五。13 号是周日，14 号是周一。
		const friday = ms("2026-12-11T22:30:00+08:00");
		expect(checkCron("0 9 13 * 1", SHANGHAI, friday, 3).runs).toEqual([
			ms("2026-12-13T09:00:00+08:00"),
			ms("2026-12-14T09:00:00+08:00"),
			ms("2026-12-21T09:00:00+08:00"),
		]);
		expect(checkCron("0 9 * * 1-5", SHANGHAI, friday, 3).runs).toEqual([
			ms("2026-12-14T09:00:00+08:00"),
			ms("2026-12-15T09:00:00+08:00"),
			ms("2026-12-16T09:00:00+08:00"),
		]);
	});
});

describe("夏令时（Europe/Berlin）", () => {
	it("拨快那天（2026-03-29）：不存在的 02:30 挪到 03:00；每 30 分钟的跳过空档", () => {
		expect(chain("30 2 * * *", BERLIN, ms("2026-03-28T12:00:00+01:00"), 2)).toEqual([
			ms("2026-03-29T03:00:00+02:00"),
			ms("2026-03-30T02:30:00+02:00"),
		]);
		expect(chain("*/30 * * * *", BERLIN, ms("2026-03-29T01:00:00+01:00"), 3)).toEqual([
			ms("2026-03-29T01:30:00+01:00"),
			ms("2026-03-29T03:00:00+02:00"),
			ms("2026-03-29T03:30:00+02:00"),
		]);
	});

	it("拨慢那天（2026-10-25）：固定的 02:30 只响第一次；每 30 分钟的在重复的那一小时两遍都响", () => {
		expect(chain("30 2 * * *", BERLIN, ms("2026-10-24T12:00:00+02:00"), 2)).toEqual([
			ms("2026-10-25T02:30:00+02:00"),
			ms("2026-10-26T02:30:00+01:00"),
		]);
		expect(chain("*/30 * * * *", BERLIN, ms("2026-10-25T01:30:00+02:00"), 5)).toEqual([
			ms("2026-10-25T02:00:00+02:00"),
			ms("2026-10-25T02:30:00+02:00"),
			ms("2026-10-25T02:00:00+01:00"),
			ms("2026-10-25T02:30:00+01:00"),
			ms("2026-10-25T03:00:00+01:00"),
		]);
	});
});

describe("时间的写法", () => {
	it("写到分钟，带星期，不带时差；按给定时区", () => {
		expect(dateTimeText(ms("2026-12-12T09:00:00+08:00"), SHANGHAI)).toBe("2026-12-12 周六 09:00");
		expect(dateTimeText(ms("2026-12-12T09:00:59+08:00"), SHANGHAI)).toBe("2026-12-12 周六 09:00");
		expect(dateTimeText(ms("2026-12-12T09:00:00+08:00"), BERLIN)).toBe("2026-12-12 周六 02:00");
	});

	it("记忆的来源里的时间：写到分钟，不带星期和时差；按给定时区，跨年也对", () => {
		const time = Date.UTC(2026, 11, 10, 12, 15, 59);
		expect(minuteText(time, SHANGHAI)).toBe("2026-12-10 20:15");
		expect(minuteText(time, "UTC")).toBe("2026-12-10 12:15");
		expect(minuteText(Date.UTC(2026, 11, 31, 16, 0), SHANGHAI)).toBe("2027-01-01 00:00");
	});

	it("晚了多少：不到 60 秒不写；为零的单位不写，不到 1 分钟的零头舍掉", () => {
		expect(lateText(0)).toBeUndefined();
		expect(lateText(59_999)).toBeUndefined();
		expect(lateText(MINUTE)).toBe("1 分");
		expect(lateText(45 * MINUTE + 59_000)).toBe("45 分");
		expect(lateText(2 * HOUR + 30 * MINUTE)).toBe("2 小时 30 分");
		expect(lateText(23 * HOUR + 30 * MINUTE)).toBe("23 小时 30 分");
		expect(lateText(DAY + 3 * HOUR)).toBe("1 天 3 小时");
		expect(lateText(DAY + 5 * MINUTE)).toBe("1 天 5 分");
		expect(lateText(2 * DAY + 2 * HOUR + 30 * MINUTE)).toBe("2 天 2 小时 30 分");
	});
});

describe("到点那条消息", () => {
	it("第一行是开头（编号、周期或只一次、原定时间，晚了不少于 1 分钟时写上），第二行起是内容", () => {
		const due = ms("2026-12-12T09:00:00+08:00");
		expect(
			deliveryText(5200, { recurring: true, content: "给用户写今天的简报。" }, due, due + 59_000, SHANGHAI),
		).toBe("［定时任务 s5200，周期，原定 2026-12-12 周六 09:00］\n给用户写今天的简报。");
		const once = ms("2026-12-12T15:00:00+08:00");
		expect(
			deliveryText(
				5210,
				{ recurring: false, content: "提醒用户给房东打电话。\n电话在笔记里。" },
				once,
				once + 2 * HOUR + 30 * MINUTE,
				SHANGHAI,
			),
		).toBe(
			"［定时任务 s5210，只一次，原定 2026-12-12 周六 15:00，晚了 2 小时 30 分］\n提醒用户给房东打电话。\n电话在笔记里。",
		);
	});

	it("自动附上找笔记前去掉开头那行：第一行以［定时任务 s 开头、以］结尾才去掉，别的原样；图片不算", () => {
		const due = ms("2026-12-12T09:00:00+08:00");
		const text = deliveryText(
			5200,
			{ recurring: true, content: "给用户写今天的简报。\n查天气。" },
			due,
			due,
			SHANGHAI,
		);
		expect(withoutHeaderLine(text)).toBe("给用户写今天的简报。\n查天气。");
		expect(withoutHeaderLine("［定时任务 s5200，周期，原定 2026-12-12 周六 09:00］")).toBe("");
		for (const other of [
			"［定时任务 s5200，周期\n给用户写今天的简报。",
			"定时任务 s5200］\n给用户写今天的简报。",
			"给用户写今天的简报。\n［定时任务 s5200，周期，原定 2026-12-12 周六 09:00］",
			"［提醒 s5200］\n给用户写今天的简报。",
		]) {
			expect(withoutHeaderLine(other)).toBe(other);
		}
		// 自动附上取文字的 userText() 用的就是它：文字消息，和内容是列表（带图片）的。
		expect(userText({ role: "user", content: text, timestamp: 0 })).toBe("给用户写今天的简报。\n查天气。");
		const withImage = [
			{ type: "text" as const, text },
			{ type: "image" as const, data: "", mimeType: "image/png" },
		];
		expect(userText({ role: "user", content: withImage, timestamp: 0 })).toBe("给用户写今天的简报。\n查天气。\n");
	});
});
