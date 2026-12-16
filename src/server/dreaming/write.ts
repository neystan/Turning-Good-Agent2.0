// 在记忆队列里核对快照、生成文件级修改清单。断点只保存替换片段和摘要，不留旧文件副本。
import { createHash } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { writeAtomically } from "../../shared/atomic-write.ts";
import { minuteText, SYSTEM_TIME_ZONE } from "../../shared/time-parts.ts";
import type { Memory } from "../memory/memory.ts";
import {
	formatNoteFile,
	type Note,
	type NoteFiles,
	type NoteScope,
	type SourceItem,
	sourceLine,
	withNote,
} from "../memory/notes.ts";
import { normalizeText, readRawText, restoreFormat } from "../text-file.ts";
import { lineChanges, tgaMdPath } from "../tga-md.ts";
import type { BatchResult } from "./plan.ts";
import type { Counts } from "./report.ts";
import { userSection } from "./validate.ts";

type Batch = Extract<BatchResult, { kind: "ok" }>;
type Change = { start: number; end: number; text: string };
type Scope = NoteScope | "profile";
type FileStep = { scope: Scope; before: string; after: string; changes: Change[] };
type Span = { start: number; end: number; sources: SourceItem[] };
type Line = { start: number; end: number; hash: string };
export type Profile = { lines: Line[]; spans: Span[] };
export type Intent = {
	lastNote: number;
	files: FileStep[];
	purge: string[];
	profile: Profile;
	notes: Counts;
	tgaMd: Counts;
};
type DraftFile = { scope: NoteScope; updates: Change[]; removals: Change[]; add: Note[]; requires: Set<NoteScope> };

/** 文件已被日常工具或手工更新，需要重新检索和判断。 */
export class StalePlan extends Error {}

/** 严格区分文件不存在和已有空文件。 */
function hash(text: string | undefined): string {
	return text === undefined ? "missing" : createHash("sha256").update(text).digest("hex");
}

/** 对同一份原文从后向前应用已经核准的片段。 */
function apply(raw: string | undefined, changes: Change[]) {
	let text = normalizeText(raw ?? "");
	for (const { start, end, text: insert } of changes.toSorted((a, b) => b.start - a.start))
		text = text.slice(0, start) + insert + text.slice(end);
	return restoreFormat(text, raw);
}

/** 展开原话和笔记的依据。去重按原对话和条目，手写来源按原编号，不能只看第一条用户消息。 */
function sourcesOf(
	batch: Batch,
	from: string[],
	time: string,
	prior?: Note,
	inherited: SourceItem[] = [],
): SourceItem[] {
	const items: SourceItem[] = [];
	const seen = new Set<string>();
	/** 旧笔记原有的记改顺序保留，新加的依据只标一次修改。 */
	function include(item: SourceItem, original = false) {
		const key =
			item.kind === "手写"
				? (item.id ?? prior?.id ?? "手写")
				: `${item.conversationId}/${item.entryId ?? item.time}`;
		if (seen.has(key)) return;
		seen.add(key);
		if (original || item.kind === "手写") items.push(item);
		else
			items.push({
				...item,
				kind: !items.length ? "记" : items.length === (prior?.sources.length ?? 0) ? "改" : "据",
			});
	}
	for (const source of prior?.sources ?? []) include(source, true);
	for (const source of inherited) include(source, true);
	for (const id of from) {
		const candidate = batch.candidates.find((c) => c.id === id);
		if (candidate) {
			for (const entryId of candidate.entryIds)
				include({ kind: "记", conversationId: candidate.conversationId, entryId, time });
		} else {
			const old = batch.notes.find((n) => n.id === id)!;
			for (const source of old.sources)
				include(source.kind === "手写" ? { kind: "手写", id: source.id ?? id } : source);
		}
	}
	return items;
}

/** 只保留用户一节的行位置和摘要，不复制档案正文。 */
function profileLines(text: string): Line[] {
	if (!text.trim()) return [];
	const { start, end } = userSection(text);
	let offset = start;
	const lines: Line[] = [];
	for (const row of text.slice(start, end).split("\n")) {
		const next = offset + row.length;
		if (row.trim()) lines.push({ start: offset, end: Math.min(next + 1, end), hash: hash(row) });
		offset = next + 1;
	}
	return lines;
}

/** 同一行在任一版本里重复时，无法单凭摘要判断它来自哪一处。 */
function uniqueLines(lines: Line[]) {
	const index = new Map<string, Line | undefined>();
	for (const line of lines) index.set(line.hash, index.has(line.hash) ? undefined : line);
	return index;
}

/** 日常编辑或手改后，按未改动的行平移来源。跨行片段只保留能确认的部分。 */
function relocate(text: string, profile: Profile): Span[] {
	const current = profileLines(text);
	const { lines, spans } = profile;
	if (
		lines.length === current.length &&
		lines.every(
			(line, i) => line.start === current[i].start && line.end === current[i].end && line.hash === current[i].hash,
		)
	)
		return spans;
	const now = uniqueLines(current);
	const retained: Span[] = [];
	for (const line of uniqueLines(lines).values()) {
		if (!line) continue;
		const next = now.get(line.hash);
		if (!next) continue;
		const delta = next.start - line.start;
		for (const span of spans) {
			const start = Math.max(span.start, line.start) + delta;
			const end = Math.min(span.end + delta, line.end + delta, next.end);
			if (start < end) retained.push({ start, end, sources: span.sources });
		}
	}
	return retained;
}

/** 只调整来源区间。单行改写保留这段的依据，多行增删优先从行首切开。 */
function trimAnchor(original: string, { start, end, text }: Change, limit: number) {
	const old = original.slice(start, end);
	if (!old.includes("\n") && !text.includes("\n")) {
		if (text.endsWith(old)) return { start, end: start, text: text.slice(0, text.length - old.length) };
		if (text.startsWith(old)) return { start: end, end, text: text.slice(old.length) };
		return { start, end, text };
	}
	// 只带上一行定位时，行尾换行符在替换区间之外。可以借它平移切点，不能借用相邻修改的原文。
	const tail = end < limit && original[end] === "\n" ? "\n" : "";
	const before = old + tail,
		after = text + tail;
	// 独立计算相同的前后缀，允许重叠。按码点比较，位置仍是字符串下标。
	let left = 0,
		right = 0;
	for (const point of before) {
		if (!after.startsWith(point, left)) break;
		left += point.length;
	}
	for (const point of [...before].reverse()) {
		if (!after.endsWith(point, after.length - right)) break;
		right += point.length;
	}
	const shorter = Math.min(before.length, after.length);
	const lineStart = before.slice(0, left).lastIndexOf("\n") + 1;
	if (left + right >= shorter) {
		// 纯插入或删除在 [shorter - right, left] 内的切法等价。优先让列表符号和正文归到同一行。
		if (lineStart >= shorter - right && (lineStart > 0 || start === 0 || original[start - 1] === "\n"))
			left = lineStart;
		right = shorter - left;
	} else {
		// 多行改写只剥去两端没变的整行。
		left = lineStart;
		const newline = before.indexOf("\n", before.length - right);
		right = newline < 0 ? 0 : before.length - newline;
	}
	return { start: start + left, end: start + before.length - right, text: after.slice(left, after.length - right) };
}

/** 档案写入仍按精确替换核准的范围执行。插入的新字不继承相邻文字的来源。 */
function profileChanges(batch: Batch, saved: Profile, time: string, intent: Intent) {
	const { tgaMd, plan } = batch;
	let profile = relocate(tgaMd, saved);
	const changes = plan.tgaMdEdits
		.map((edit) => {
			const start = tgaMd.trim() ? tgaMd.indexOf(edit.oldText) : 0;
			return {
				start,
				end: tgaMd.trim() ? start + edit.oldText.length : tgaMd.length,
				text: tgaMd.trim() ? edit.newText : plan.nextTgaMd,
				from: edit.from,
			};
		})
		.sort((a, b) => a.start - b.start);
	for (let i = changes.length - 1; i >= 0; i--) {
		const change = changes[i];
		const { start, end, text } = trimAnchor(tgaMd, change, changes[i + 1]?.start ?? tgaMd.length);
		if (start === end && !text) continue;
		const delta = text.length - (end - start);
		const retained: Span[] = [];
		const inherited: SourceItem[] = [];
		for (const span of profile) {
			if (span.end <= start) retained.push(span);
			else if (span.start >= end) retained.push({ ...span, start: span.start + delta, end: span.end + delta });
			else {
				// 从后往前替换。与本处重叠的旧片段仍使用原坐标，右边未改动的部分需平移。
				if (span.start < start) retained.push({ ...span, end: start });
				if (span.end > end)
					retained.push({
						start: end + delta,
						end: span.end + delta,
						sources: span.sources,
					});
				if (end > start) inherited.push(...span.sources);
			}
		}
		if (text)
			retained.push({
				start,
				end: start + text.length,
				sources: sourcesOf(batch, change.from, time, undefined, inherited),
			});
		profile = retained;
	}
	intent.profile = { lines: profileLines(plan.nextTgaMd), spans: profile };
	const { added, removed } = lineChanges(tgaMd, plan.nextTgaMd);
	const edited = Math.min(added.length, removed.length);
	intent.tgaMd = { added: added.length - edited, deleted: removed.length - edited, edited };
	return changes.map(({ start, end, text }) => ({ start, end, text }));
}

/** 在原笔记所在的位置替换，保留其他条目、说明和空行。 */
function locate(files: NoteFiles, old: Note, text: string): Change {
	const file = files.file(old.scope)!;
	let start = 0;
	for (const part of file.parts) {
		const length = formatNoteFile({ scope: file.scope, parts: [part] }).length;
		if (part.kind === "note" && part.note.id === old.id) return { start, end: start + length, text };
		start += length;
	}
	throw new StalePlan();
}

/** 模型只能给作用范围和内容。程序确定新编号、来源和文件顺序。 */
async function prepare(
	files: NoteFiles,
	dataDir: string,
	batch: Batch,
	lastNote: number,
	now: number,
	profile: Profile,
): Promise<Intent> {
	const time = minuteText(now, SYSTEM_TIME_ZONE);
	const intent: Intent = {
		lastNote,
		files: [],
		purge: [],
		profile,
		notes: { added: 0, edited: 0, deleted: 0 },
		tgaMd: { added: 0, edited: 0, deleted: 0 },
	};
	const raw = await readRawText(tgaMdPath(dataDir));
	if (normalizeText(raw ?? "") !== batch.tgaMd) throw new StalePlan();
	for (const old of batch.notes) {
		const current = files.find(old.id);
		if (
			!current ||
			current.content !== old.content ||
			current.scope !== old.scope ||
			sourceLine(current) !== sourceLine(old)
		)
			throw new StalePlan();
	}
	/** 将实际格式算进前后摘要。 */
	function stage(scope: Scope, before: string | undefined, changes: Change[]) {
		const next = apply(before, changes);
		if (next !== before) intent.files.push({ scope, before: hash(before), after: hash(next), changes });
		return next;
	}
	if (batch.tgaMd !== batch.plan.nextTgaMd) {
		const next = stage("profile", raw, profileChanges(batch, profile, time, intent));
		if (normalizeText(next) !== batch.plan.nextTgaMd) throw new StalePlan();
	}
	const drafts = new Map<NoteScope, DraftFile>();
	/** 同一个文件里的操作合成一次替换。 */
	function draft(scope: NoteScope) {
		const found = drafts.get(scope);
		if (found) return found;
		const d: DraftFile = { scope, updates: [], removals: [], add: [], requires: new Set() };
		drafts.set(scope, d);
		return d;
	}
	const deleted = new Set(batch.plan.notes.filter((n) => n.action === "delete").map((n) => n.id));
	for (const action of batch.plan.notes) {
		const old = action.action === "add" ? undefined : batch.notes.find((n) => n.id === action.id)!;
		if (old && (action.action === "delete" || action.scope !== old.scope)) {
			draft(old.scope).removals.push(locate(files, old, ""));
			intent.purge.push(old.id);
		}
		if (action.action === "delete") {
			intent.notes.deleted++;
			continue;
		}
		let id = old?.id;
		if (!id) {
			do id = `d${++intent.lastNote}`;
			while (files.find(id));
		}
		const note: Note = {
			id,
			scope: action.scope,
			content: action.content,
			sources: sourcesOf(batch, action.from, time, old),
		};
		const target = draft(note.scope);
		if (old?.scope === note.scope) {
			if (old.content === note.content && sourceLine(old) === sourceLine(note)) continue;
			target.updates.push(locate(files, old, `- ${note.content}\n${sourceLine(note)}\n`));
		} else target.add.push(note);
		if (old) intent.notes.edited++;
		else intent.notes.added++;
		// 移动或合并时，包含旧条目的文件必须等目标文件写成。
		for (const source of batch.notes) {
			if (
				source.scope !== note.scope &&
				(source.id === old?.id || (deleted.has(source.id) && action.from.includes(source.id)))
			)
				draft(source.scope).requires.add(note.scope);
		}
	}
	const contents = new Map<NoteScope, string | undefined>();
	for (const d of drafts.values()) {
		const content = await readRawText(files.path(d.scope));
		const text = normalizeText(content ?? "");
		const file = files.file(d.scope);
		if ((file ? formatNoteFile(file) : "") !== (text && !text.endsWith("\n") ? `${text}\n` : text))
			throw new StalePlan();
		contents.set(d.scope, content);
		if (d.add.length) {
			const insertion = d.add
				.map((n, i) =>
					!text && !i ? formatNoteFile(withNote(undefined, n)) : `- ${n.content}\n${sourceLine(n)}\n`,
				)
				.join("");
			d.updates.push({
				start: text.length,
				end: text.length,
				text: (text && !text.endsWith("\n") ? "\n" : "") + insertion,
			});
		}
	}
	while (drafts.size) {
		const ready = [...drafts.values()].find((d) => [...d.requires].every((s) => !drafts.has(s)));
		if (ready) {
			stage(ready.scope, contents.get(ready.scope), [...ready.updates, ...ready.removals]);
			drafts.delete(ready.scope);
			continue;
		}
		// 两个文件互换时不存在先后顺序。先各自接收新条目，再移除旧条目。
		for (const d of drafts.values()) {
			if (d.updates.length) {
				const after = stage(d.scope, contents.get(d.scope), d.updates);
				for (const removal of d.removals) {
					const shift = d.updates
						.filter((c) => c.start < removal.start)
						.reduce((n, c) => n + c.text.length - c.end + c.start, 0);
					removal.start += shift;
					removal.end += shift;
				}
				d.updates = [];
				contents.set(d.scope, after);
			}
			d.requires.clear();
		}
	}
	return intent;
}

/** 整批先核对，再在每次改名之前复核。恢复时允许文件已经是最终状态或互换过程的中间状态。 */
async function install(files: NoteFiles, dataDir: string, intent: Intent, signal?: AbortSignal) {
	const pending: FileStep[] = [];
	const done = new Set<Scope>();
	/** 只从程序给出的范围定位文件。 */
	const path = (scope: Scope) => (scope === "profile" ? tgaMdPath(dataDir) : files.path(scope));
	for (const step of intent.files.toReversed()) {
		if (done.has(step.scope)) continue;
		const current = hash(await readRawText(path(step.scope)));
		if (current === step.after) {
			done.add(step.scope);
			continue;
		}
		pending.unshift(step);
		if (current === step.before) done.add(step.scope);
	}
	if (pending.some((step) => !done.has(step.scope))) throw new StalePlan();
	for (const step of pending) {
		signal?.throwIfAborted();
		const target = path(step.scope);
		const current = await readRawText(target);
		if (hash(current) !== step.before) throw new StalePlan();
		const text = apply(current, step.changes);
		if (hash(text) !== step.after) throw new StalePlan();
		await mkdir(dirname(target), { recursive: true, mode: 0o700 });
		await writeAtomically(target, text, async () => {
			signal?.throwIfAborted();
			if (hash(await readRawText(target)) !== step.before) throw new StalePlan();
			return current === undefined ? undefined : (await stat(target)).mode & 0o777;
		});
	}
}

/**
 * 整批因为别的文件被改过而放弃（StalePlan）时，看清单里档案那一步是不是已经写成：TGA.md 现在的内容和写后摘要
 * 一致就是。写成的文字已经生效，调用方要保留它的来源和计数（全仓审阅第 6 项）。清单里没有档案这一步、
 * 档案之后又被改过、或者读不了时返回 false：不能确认就不给这段文字配来源。
 */
export async function profileWritten(dataDir: string, intent: Intent): Promise<boolean> {
	const step = intent.files.findLast((file) => file.scope === "profile");
	if (!step) return false;
	try {
		return hash(await readRawText(tgaMdPath(dataDir))) === step.after;
	} catch {
		return false;
	}
}

/** 在内存校验与实际写入之间持久化清单，重启用同一份清单，不再请求模型。 */
export async function writeBatch(
	memory: Memory,
	dataDir: string,
	work:
		| Intent
		| { batch: Batch; lastNote: number; now: number; profile: Profile; save: (intent: Intent) => Promise<void> },
	signal?: AbortSignal,
) {
	const scopes =
		"files" in work
			? work.files.map((f) => f.scope)
			: [
					...work.batch.notes.map((n) => n.scope),
					...work.batch.plan.notes.flatMap((n) => (n.action === "delete" ? [] : [n.scope])),
				];
	const affected = [...new Set(scopes.filter((s): s is NoteScope => s !== "profile"))];
	const purge: string[] = [];
	const result = await memory.changeFiles(affected, purge, async (files) => {
		let intent: Intent;
		if ("files" in work) intent = work;
		else {
			intent = await prepare(files, dataDir, work.batch, work.lastNote, work.now, work.profile);
			await work.save(intent);
		}
		await install(files, dataDir, intent, signal);
		purge.push(...intent.purge);
		return intent;
	});
	await memory.vectorsIdle();
	return result;
}
