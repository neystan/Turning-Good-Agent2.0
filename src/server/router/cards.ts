// Router 的卡片（阶段文档 C-1 的 6.6）：每次请求前读各 worker 的标题、状态、时间和最近一次回答，拼成一段文字，附在这次要回应的
// 最后一条用户消息后面，只用于这一次请求，不存进对话。每条用户消息第一次请求时拼一次，留底在 <数据目录>/router/cards.jsonl；
// 这一轮后面的请求、出错重试、重启后的恢复都照留底原样附上，不重拼。工具 worker 的 list 也用这里的读法和第一行的写法。
// 卡片里有对话内容，不写进后端日志（规格 3.9）。
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord";
import type { Message, UserMessage } from "@earendil-works/pi-ai";
import {
	type ConversationId,
	type Cursor,
	type DocumentReader,
	type EntryId,
	type EntryRecord,
	type Harness,
	type HookApi,
	InboxDoc,
	LiveDoc,
	type RunFailure,
	type Tx,
} from "@earendil-works/pi-durable";
import { collapseSpaces } from "../../shared/text.ts";
import { timeParts } from "../../shared/time-parts.ts";
import { runningCommands } from "../background/bash.ts";
import { isCompactionSummary } from "../compaction-summary.ts";
import { assistantText, unansweredText } from "../relay.ts";
import { liveSchedules } from "../schedule/tool.ts";
import type { ReadCommit } from "../storage.ts";
import { activeChildren } from "../subagent/tool.ts";
import { errorCode, readRawText } from "../text-file.ts";
import { dailyId, firstMessageTitle, isWorker, storedTitle } from "./worker.ts";

/** 卡片的第一行，写明一共几个 worker（C-2 的 6.6：C-1 复测里 Router 答"14 个"，卡片上只有 11 个）。 */
export function cardHead(count: number): string {
	return `（以下是现在各 worker 的情况，一共 ${count} 个，后端自动附的，不是用户说的）`;
}
/** 《日常》那一行标在标题后面的话：说明里的"交给《日常》"指的就是它（阶段文档 C-1 的 9.7）。 */
const DAILY_MARK = "（零碎的话都交给它）";
/** 回答不超过这么多个字时整段写出，超过时只写开头和结尾。 */
const ANSWER_FULL = 200;
/** 开头、结尾各取几个字。 */
const ANSWER_END = 100;
/** 分页读取时每页几条。 */
const PAGE_SIZE = 50;
/** 找最近的回答时最多往回读几页。 */
const ANSWER_PAGES = 4;

/** 一个 worker 现在的情况，卡片的一段。 */
export type WorkerStatus = {
	readonly id: number;
	/** 标题（6.4）；没有时为空字符串。 */
	readonly title: string;
	/** 是不是《日常》：第一行在标题后面标上 DAILY_MARK。 */
	readonly daily?: boolean;
	/** 正在做时是这一轮第一条条目的时间，拿不到时为 null；闲着时没有。 */
	readonly runningSince?: number | null;
	/** 最后一条回答的时间；从没回答过时没有。 */
	readonly lastAnswerAt?: number;
	/** 上一轮没答成的原因，已经写成中文；正在做、或者上一轮答成了时没有。 */
	readonly failure?: string;
	/** 收件箱里排着的用户消息有几条。 */
	readonly queued: number;
	/** 后台：在干活的子 agent、在跑的后台命令、在等的定时任务各几个。 */
	readonly subagents: number;
	readonly commands: number;
	readonly schedules: number;
	/** 最近一条有文字的回答；没有时为空字符串。 */
	readonly lastText: string;
};

/** 按系统时区写时间：和 now 同一天时写 HH:mm，不是当天时写 MM-DD HH:mm。 */
function clockText(time: number, now: number, timeZone: string): string {
	const at = timeParts(time, timeZone);
	return at.date === timeParts(now, timeZone).date ? at.time : `${at.date.slice(5)} ${at.time}`;
}

/**
 * 一个 worker 的第一行（6.6）：编号、标题（《日常》后面加标记），接着用"｜"隔开的几项状态：在做（几点开始）、
 * 闲着（几点答完）或还没有回答过；上一轮没答成的原因；排着几条消息；后台的子 agent、后台命令、定时任务，为 0 的不写。
 * 时间一律写绝对时间，同一条用户消息的几次请求里卡片的文字不变。list 也用这一行。
 */
export function statusLine(status: WorkerStatus, now: number, timeZone: string): string {
	const parts: string[] = [];
	if (status.runningSince !== undefined) {
		parts.push(status.runningSince === null ? "在做" : `在做，${clockText(status.runningSince, now, timeZone)} 开始`);
	} else if (status.lastAnswerAt !== undefined) {
		parts.push(`闲着，${clockText(status.lastAnswerAt, now, timeZone)} 答完`);
	} else {
		parts.push("还没有回答过");
	}
	if (status.failure !== undefined) parts.push(`上一轮没答成：${status.failure}`);
	if (status.queued > 0) parts.push(`有 ${status.queued} 条消息排着`);
	const background = [
		...(status.subagents > 0 ? [`${status.subagents} 个子 agent 在干`] : []),
		...(status.commands > 0 ? [`${status.commands} 条后台命令在跑`] : []),
		...(status.schedules > 0 ? [`${status.schedules} 个定时任务在等`] : []),
	];
	if (background.length > 0) parts.push(`后台：${background.join("、")}`);
	const mark = status.daily === true ? DAILY_MARK : "";
	return `#${status.id}${status.title === "" ? "" : ` ${status.title}`}${mark}｜${parts.join("｜")}`;
}

/**
 * 最近一条有文字的回答（6.6）：空白合成一个空格；不超过 200 个字时只写"回答："一行全文；超过时"开头："取前 100 个字、
 * "结尾："取后 100 个字，截掉的一头加"……"。按码点数字。没有文字时不写。
 */
export function answerLines(text: string): string[] {
	const flat = collapseSpaces(text);
	if (flat === "") return [];
	const chars = [...flat];
	if (chars.length <= ANSWER_FULL) return [`  回答：${flat}`];
	return [`  开头：${chars.slice(0, ANSWER_END).join("")}……`, `  结尾：……${chars.slice(-ANSWER_END).join("")}`];
}

/** 整张卡片：第一行说明（写着一共几个），下面每个 worker 一段，按编号排。没有 worker 时只有第一行。 */
export function cardText(statuses: readonly WorkerStatus[], now: number, timeZone: string): string {
	const lines = [cardHead(statuses.length)];
	for (const status of statuses) lines.push(statusLine(status, now, timeZone), ...answerLines(status.lastText));
	return lines.join("\n");
}

/** 没答成的原因写成中文：被中止写"被中止"，其余照送信任务的写法（relay.ts 的 unansweredText()）。 */
function failureText(failure: RunFailure): string {
	return failure.reason === "aborted" ? "被中止" : unansweredText(failure.reason, failure.detail);
}

/** 是不是一条回答：正常结束（stop）或者到了输出上限（length）的 pi.assistant；调工具的、出错的、被中止的不算。 */
function isAnswer(entry: EntryRecord): boolean {
	const message = entry.model?.[0];
	return (
		entry.kind === "pi.assistant" &&
		message?.role === "assistant" &&
		(message.stopReason === "stop" || message.stopReason === "length")
	);
}

/** 从最新的往前读，找最后一条回答的时间和最近一条有文字的回答，最多读 ANSWER_PAGES 页。要在一次提交里调用，只读。 */
async function latestAnswer(tx: Tx, id: ConversationId): Promise<{ at?: number; text: string }> {
	let at: number | undefined;
	let cursor: Cursor | undefined;
	for (let page = 0; page < ANSWER_PAGES; page++) {
		const { items, next } = await tx.scanEntries({ conversationId: id, order: "descending" }, PAGE_SIZE, cursor);
		for (const entry of items) {
			if (!isAnswer(entry)) continue;
			at ??= entry.model?.[0]?.timestamp;
			const text = assistantText(entry);
			if (text !== "") return { ...(at === undefined ? {} : { at }), text };
		}
		if (next === undefined) break;
		cursor = next;
	}
	return { ...(at === undefined ? {} : { at }), text: "" };
}

/** 一条条目里消息的时间；没有这条条目或者它不带消息时为 undefined。 */
async function entryTime(tx: Tx, id: EntryId | undefined): Promise<number | undefined> {
	if (id === undefined) return undefined;
	return (await tx.entry(id))?.model?.[0]?.timestamp;
}

/** 按对话编号数个数。 */
function countBy(ids: readonly number[]): Map<number, number> {
	const counts = new Map<number, number>();
	for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
	return counts;
}

/** 卡片的一段里除了标题以外的部分。 */
type Row = Omit<WorkerStatus, "title">;

/**
 * 在一次只读提交里读出所有 worker 除标题以外的情况，按编号排。pi.live、pi.inbox 每个对话建好时就有，tx.doc() 读它们
 * 不会新建；后台的活照 /tasks 的读法（tasks.ts），按发起它的对话算。
 */
async function readRows(tx: Tx): Promise<Row[]> {
	const ids: ConversationId[] = [];
	let cursor: Cursor | undefined;
	do {
		const page = await tx.scanConversations({}, PAGE_SIZE, cursor);
		for (const record of page.items) if (isWorker(record)) ids.push(record.id);
		cursor = page.next;
	} while (cursor !== undefined);
	ids.sort((a, b) => a - b);
	const schedules = countBy((await liveSchedules(tx)).map((item) => item.conversationId));
	const commands = countBy((await runningCommands(tx)).map((item) => item.conversationId));
	const subagents = countBy((await activeChildren(tx)).map((item) => item.parent));
	const rows: Row[] = [];
	for (const id of ids) {
		const live = await tx.doc(LiveDoc, id);
		const inbox = await tx.doc(InboxDoc, id);
		const answer = await latestAnswer(tx, id);
		let state: Pick<Row, "runningSince" | "failure"> = {};
		if (live.run !== undefined) state = { runningSince: (await entryTime(tx, live.run.first)) ?? null };
		else if (live.runFailure !== undefined) state = { failure: failureText(live.runFailure) };
		rows.push({
			id,
			...state,
			...(answer.at === undefined ? {} : { lastAnswerAt: answer.at }),
			queued: inbox.items.filter((item) => item.mode !== "write").length,
			subagents: subagents.get(id) ?? 0,
			commands: commands.get(id) ?? 0,
			schedules: schedules.get(id) ?? 0,
			lastText: answer.text,
		});
	}
	return rows;
}

/**
 * 读出所有 worker 现在的情况，按编号排（卡片和 list 用）。read 是只读提交，reader 读已提交的文档：标题从 tga.worker 读，
 * 不在提交里读，免得给没有这个文档的 worker 建一个；没有记着标题的，再开一次提交用第一条用户消息的开头。
 * 《日常》的编号从 #1 的 tga.router 读，给它那一段标上 daily。
 */
export async function readStatuses(
	read: ReadCommit,
	reader: DocumentReader,
	context: Context,
): Promise<WorkerStatus[]> {
	const rows = await read(readRows);
	const daily = await dailyId(reader, context);
	const stored = await Promise.all(rows.map((row) => storedTitle(reader, row.id as ConversationId, context)));
	const missing = rows.filter((_, index) => stored[index] === undefined).map((row) => row.id as ConversationId);
	const fallback =
		missing.length === 0
			? new Map<number, string>()
			: await read(async (tx) => {
					const titles = new Map<number, string>();
					for (const id of missing) titles.set(id, await firstMessageTitle(tx, id));
					return titles;
				});
	return rows.map((row, index) => ({
		...row,
		title: stored[index] ?? fallback.get(row.id) ?? "",
		...(row.id === daily ? { daily: true } : {}),
	}));
}

/** 留底的一行：用户消息的时间、它的条目编号（找得到时）和卡片的全文。 */
type CardRecord = { readonly time: number; readonly entryId?: number; readonly text: string };

/** 读进内存的留底：按消息的时间，以及文件末尾有没有换行。 */
type Loaded = { readonly byTime: Map<number, string>; unterminated: boolean };

/** 是不是一行认得出的留底。 */
function isCardRecord(value: unknown): value is CardRecord {
	const record = value as CardRecord | null;
	return (
		typeof record === "object" &&
		record !== null &&
		Number.isFinite(record.time) &&
		typeof record.text === "string" &&
		(record.entryId === undefined || Number.isInteger(record.entryId))
	);
}

/**
 * 卡片的留底 <数据目录>/router/cards.jsonl（6.6）：第一次用到时读进内存，之后只往文件末尾加行，照附上记录的做法
 * （memory/recall.ts）；目录只有自己能进，新文件只有自己能读写。文件不设上限。加行排成一队，一次一行。
 */
export class CardRecords {
	readonly #path: string;
	readonly #log: (line: string) => void;
	#loaded: Promise<Loaded> | undefined;
	#queue: Promise<unknown> = Promise.resolve();

	/** dataDir 是数据目录，log 写后端日志（不写卡片的内容）。 */
	constructor(dataDir: string, log: (line: string) => void) {
		this.#path = join(dataDir, "router", "cards.jsonl");
		this.#log = log;
	}

	/** 读文件：认不出的行跳过、记一行日志，时间重复的以先写的为准。文件不存在时是空的；读不了时抛错，下次再读。 */
	#load(): Promise<Loaded> {
		this.#loaded ??= (async () => {
			const text = (await readRawText(this.#path)) ?? "";
			const byTime = new Map<number, string>();
			let broken = 0;
			for (const line of text.split("\n")) {
				if (line.trim() === "") continue;
				let value: unknown;
				try {
					value = JSON.parse(line);
				} catch {
					value = undefined;
				}
				if (!isCardRecord(value)) broken++;
				else if (!byTime.has(value.time)) byTime.set(value.time, value.text);
			}
			if (broken > 0) this.#log(`卡片留底 ${this.#path} 有 ${broken} 行认不出，跳过`);
			return { byTime, unterminated: text !== "" && !text.endsWith("\n") };
		})().catch((error: unknown) => {
			this.#loaded = undefined;
			throw error;
		});
		return this.#loaded;
	}

	/** 这条用户消息（按它的时间）留底的卡片；没有时为 undefined。 */
	async get(time: number): Promise<string | undefined> {
		return (await this.#load()).byTime.get(time);
	}

	/** 留底一张卡片：往文件末尾加一行，再记进内存；已经有同一时间的就不加。 */
	append(record: CardRecord): Promise<void> {
		const work = this.#queue.then(async () => {
			const loaded = await this.#load();
			if (loaded.byTime.has(record.time)) return;
			await mkdir(join(this.#path, ".."), { recursive: true, mode: 0o700 });
			const line = `${loaded.unterminated ? "\n" : ""}${JSON.stringify(record)}\n`;
			await appendFile(this.#path, line, { mode: 0o600 });
			loaded.unterminated = false;
			loaded.byTime.set(record.time, record.text);
		});
		this.#queue = work.catch(() => {});
		return work;
	}
}

/** 在用户消息末尾空一行接上卡片；内容是列表（带图片）时加一段文字。返回新的消息，不改原来的。 */
function withCard(message: UserMessage, card: string): UserMessage {
	const text = `\n\n${card}`;
	if (typeof message.content === "string") return { ...message, content: message.content + text };
	return { ...message, content: [...message.content, { type: "text", text }] };
}

/** 按消息的时间找它的条目编号：从最新的条目往前读一页，找带着这个时间的用户消息。找不到时为 undefined。 */
async function entryIdByTime(api: HookApi, time: number, context: Context): Promise<number | undefined> {
	const { items } = await api.entries({ order: "descending" }, PAGE_SIZE, undefined, context);
	return items.find((entry) => {
		const message = entry.model?.[0];
		return message?.role === "user" && message.timestamp === time;
	})?.id;
}

/** Cards 要用的东西：数据目录、写后端日志的函数、Harness 的时钟、系统时区，以及打开以后的 Harness。 */
export type CardOptions = {
	readonly dataDir: string;
	readonly log: (line: string) => void;
	readonly now: () => number;
	readonly timeZone: string;
	readonly harness: () => Harness;
};

/** Router 请求前的钩子用来附卡片（6.6）。 */
export class Cards {
	readonly #records: CardRecords;
	readonly #options: CardOptions;

	/** 留底放在数据目录的 router/cards.jsonl。 */
	constructor(options: CardOptions) {
		this.#options = options;
		this.#records = new CardRecords(options.dataDir, options.log);
	}

	/**
	 * 给这次请求附上卡片：附在最后一条用户消息（压缩摘要不算）后面。这条消息已经留底过卡片时照原样附上；没有时现拼、
	 * 留底以后附上。留底读不了、写不进时照常附上现拼的，日志记一行；读各 worker 出错时这次请求不附，日志记一行。
	 * 请求被中止时照常抛出。返回新的消息列表，不改原来的。
	 */
	async attach(messages: readonly Message[], api: HookApi, context: Context): Promise<readonly Message[]> {
		const index = messages.findLastIndex((message) => message.role === "user" && !isCompactionSummary(message));
		const message = messages[index];
		if (message?.role !== "user") return messages;
		const { log } = this.#options;
		let text = await this.#records.get(message.timestamp).catch((error: unknown) => {
			log(`读不了 Router 的卡片留底，这次现拼：${errorCode(error)}`);
			return undefined;
		});
		if (text === undefined) {
			try {
				const read: ReadCommit = (work) => this.#options.harness().commit(work, context);
				const statuses = await readStatuses(read, api, context);
				text = cardText(statuses, this.#options.now(), this.#options.timeZone);
			} catch (error) {
				if (context.abortSignal?.aborted) throw error;
				log(`读各 worker 的情况时出错，这次请求不附卡片：${errorCode(error)}`);
				return messages;
			}
			const entryId = await entryIdByTime(api, message.timestamp, context).catch(() => undefined);
			await this.#records
				.append({ time: message.timestamp, ...(entryId === undefined ? {} : { entryId }), text })
				.catch((error: unknown) => log(`Router 的卡片留底写不进去，这次照常附上：${errorCode(error)}`));
		}
		const card = text;
		return messages.map((item, at) => (at === index && item.role === "user" ? withCard(item, card) : item));
	}
}
