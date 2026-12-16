// 给人和模型看的时间：按给定时区拆出日期、星期、时分和时差。后端的时间标记（server/extension.ts）、定时任务（server/schedule/）、
// 后台命令（server/background/）和 CLI 的定时任务结果行共用。只用 JavaScript 自带的 Intl，server/ 和 cli/ 都可以引入。

/** 这个进程的系统时区，启动时读一次。后端的消息时间标记、定时任务、记忆的来源和记忆整理共用这一个。 */
export const SYSTEM_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Intl 给出的英文星期缩写对应的中文。 */
const WEEKDAYS: Readonly<Record<string, string>> = {
	Mon: "周一",
	Tue: "周二",
	Wed: "周三",
	Thu: "周四",
	Fri: "周五",
	Sat: "周六",
	Sun: "周日",
};

/**
 * 各时区的日期格式化器。每次请求都要给上下文里的每条用户消息加标记，新建一个格式化器比格式化一次慢十几倍，
 * 所以每个时区只建一次。实际只有后端的系统时区一个，测试里另有几个。
 */
const formatters = new Map<string, Intl.DateTimeFormat>();

/** 取给定时区的格式化器，第一次用到时新建。时区名不对时 Intl 抛错，不放进缓存。 */
function formatterFor(timeZone: string): Intl.DateTimeFormat {
	let format = formatters.get(timeZone);
	if (format === undefined) {
		format = new Intl.DateTimeFormat("en-US", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			weekday: "short",
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
			timeZoneName: "longOffset",
		});
		formatters.set(timeZone, format);
	}
	return format;
}

/** 一个时刻在某个时区里的各部分：日期 2026-12-12、星期 周六、时分 09:00、时差 +08:00。 */
export type TimeParts = {
	readonly date: string;
	readonly weekday: string;
	readonly time: string;
	readonly offset: string;
};

/** 把毫秒时间戳按给定时区拆开。时差按那一刻算，有夏令时的时区冬天和夏天不同。 */
export function timeParts(timestamp: number, timeZone: string): TimeParts {
	const parts = Object.fromEntries(
		formatterFor(timeZone)
			.formatToParts(timestamp)
			.map((part) => [part.type, part.value]),
	);
	// 时差为零时 longOffset 只写 GMT，其他时候是 GMT+08:00 这样。
	const offset = parts.timeZoneName === "GMT" ? "+00:00" : parts.timeZoneName.slice("GMT".length);
	return {
		date: `${parts.year}-${parts.month}-${parts.day}`,
		weekday: WEEKDAYS[parts.weekday],
		time: `${parts.hour}:${parts.minute}`,
		offset,
	};
}

/** 给人看的时间：按给定时区写到分钟，带星期，不带时差，比如 2026-12-12 周六 09:00。 */
export function dateTimeText(timestamp: number, timeZone: string): string {
	const { date, weekday, time } = timeParts(timestamp, timeZone);
	return `${date} ${weekday} ${time}`;
}

/** 记忆的来源、搜对话的结果里的时间：按给定时区写到分钟，不带星期和时差，比如 2026-12-10 20:15。 */
export function minuteText(timestamp: number, timeZone: string): string {
	const { date, time } = timeParts(timestamp, timeZone);
	return `${date} ${time}`;
}

/**
 * 给人看的时长（后台命令和子 agent 的用时、时限，B-7）：为零的单位不写，满 1 小时不写秒，
 * 比如"45 秒""12 分 30 秒""2 小时 5 分"；不到 1 秒写"不到 1 秒"。
 */
export function durationText(ms: number): string {
	const seconds = Math.floor(ms / 1000);
	if (seconds < 1) return "不到 1 秒";
	const hours = Math.floor(seconds / 3600);
	const units: [number, string][] =
		hours > 0
			? [
					[hours, "小时"],
					[Math.floor((seconds % 3600) / 60), "分"],
				]
			: [
					[Math.floor(seconds / 60), "分"],
					[seconds % 60, "秒"],
				];
	return units
		.filter(([value]) => value > 0)
		.map(([value, unit]) => `${value} ${unit}`)
		.join(" ");
}
