// 定时任务的时间（阶段文档 B-6 的 6.2）：检查 5 段 cron，按系统时区算下一次；时间和"晚了多少"的写法。
// 只用调用方传进来的时刻（Harness 的时钟），不读 Date.now()，测试里换成假时钟也对得上。
import { Cron } from "croner";
import { timeParts } from "../../shared/time-parts.ts";

/** cron 写错时给模型的写法说明（6.3）。 */
export const CRON_USAGE =
	"cron 要 5 段：分 时 日 月 星期，按用户消息时间标记的那个时区；比如 0 9 * * *（每天 9:00）、0 9 * * 1-5（工作日 9:00）；只一次的把分、时、日、月写死（比如 0 15 12 12 *），recurring 填 false";

/**
 * 解析 cron，建一个只用来算时间的 Cron（不传回调就不挂定时器），按给定时区算。按空白拆开必须正好 5 段：
 * croner 的 5 段模式也接受 @daily 这类写法，所以段数由这里先查。日和星期同时限定时取"或"，是 croner 的默认。
 * 返回整理好的写法（段之间一个空格）和 Cron；写错时抛错，写明错在哪，再附上写法。
 */
function parseCron(cron: string, timeZone: string): { pattern: string; job: Cron } {
	const fields = cron
		.trim()
		.split(/\s+/u)
		.filter((field) => field !== "");
	const pattern = fields.join(" ");
	if (fields.length !== 5) throw new Error(`cron「${pattern}」有 ${fields.length} 段。${CRON_USAGE}`);
	try {
		return { pattern, job: new Cron(pattern, { timezone: timeZone, mode: "5-part" }) };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new Error(`cron「${pattern}」写得不对（${reason}）。${CRON_USAGE}`);
	}
}

/** 检查过的 cron：整理好的写法，以及从给定时刻往后的前几次（毫秒，最早的在前）。 */
export type CheckedCron = { readonly pattern: string; readonly runs: readonly number[] };

/**
 * 建定时任务时检查 cron，算出 after 以后（严格晚于 after）的前 count 次，至少有一次。写错、以后不会再响（比如 2 月 30 日）时抛错。
 * cron 没有年份：写死的时间刚过去，会算成明年的同一天。
 */
export function checkCron(cron: string, timeZone: string, after: number, count: number): CheckedCron {
	const { pattern, job } = parseCron(cron, timeZone);
	const runs = job.nextRuns(count, new Date(after)).map((date) => date.getTime());
	if (runs.length === 0)
		throw new Error(`cron「${pattern}」以后不会再响（比如 2 月 30 日这种不存在的日子）。${CRON_USAGE}`);
	return { pattern, runs };
}

/** 周期的定时任务送出以后算下一次：after 以后（严格晚于 after）第一个对得上的时刻；以后不会再响时为 undefined。 */
export function nextRun(pattern: string, timeZone: string, after: number): number | undefined {
	return parseCron(pattern, timeZone).job.nextRun(new Date(after))?.getTime();
}

/** 给人看的时间：按给定时区写到分钟，带星期，不带时差，比如 2026-12-12 周六 09:00。 */
export function dueText(timestamp: number, timeZone: string): string {
	const { date, weekday, time } = timeParts(timestamp, timeZone);
	return `${date} ${weekday} ${time}`;
}

/**
 * 晚了多少（6.2）：写成"2 小时 30 分""1 天 3 小时""45 分"，为零的单位不写，不到 1 分钟的零头舍掉。
 * 不到 60 秒时为 undefined：不写晚了。
 */
export function lateText(lateMs: number): string | undefined {
	const minutes = Math.floor(lateMs / 60_000);
	if (minutes < 1) return undefined;
	const units: [number, string][] = [
		[Math.floor(minutes / 1440), "天"],
		[Math.floor((minutes % 1440) / 60), "小时"],
		[minutes % 60, "分"],
	];
	return units
		.filter(([value]) => value > 0)
		.map(([value, unit]) => `${value} ${unit}`)
		.join(" ");
}
