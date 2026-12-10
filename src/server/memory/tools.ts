// 记忆的两个工具（阶段文档 B-5 的 6.2、6.5）和系统提示片段 memory（6.6）：
// note 记、改、删笔记；recall 找记忆。说明用英文（和 edit_tga_md 一样），给模型的结果和报错用中文。
import type { Context } from "@earendil-works/chord";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { Memory, Writer } from "./memory.ts";
import { charCount, NOTE_LIMIT, type Note, normalizeContent, noteLine, scopeLabel } from "./notes.ts";

/** 系统提示片段 memory 的全文（6.6），两种模式一样。 */
export const MEMORY_SECTION =
	'笔记：除了 TGA.md，你还有笔记，一条记一件事，分全局（所有对话共用）和对话独享两种。用户每条消息的后面，可能附着几条后端根据这句话自动找到的笔记，开头一行是"（以下是根据这句话自动找到的笔记……）"，那不是用户说的话。用 note 记、改、删笔记；用 recall 搜笔记、搜以前所有对话里说过的话、看某条消息的前后文。附上的不够，或者用户提到以前的事时，先用 recall 搜，再回答。';

/** note 的说明（6.2）。其中的要求只是提示词里的约束，不是防线。 */
const NOTE_DESCRIPTION = `Record, edit, or delete notes: your long-term memory besides TGA.md, one fact per note. A note is global (shared by all conversations) or belongs to this conversation only. Notes relevant to a user message are attached after it automatically.
When to add: the user says "remember" or "don't forget"; or you learn something likely useful later: the user and people around them, plans and schedules, recent events in their life, specific habits, how far a piece of work has got, what was decided.
Do not record: what TGA.md already says; stable preferences (put them in ## 用户 of TGA.md with edit_tga_md); general knowledge that can be looked up again; secrets such as passwords, API keys, ID numbers, or bank account numbers.
How to write: one fact per note; self-contained, so it makes sense on its own (say who and what, not "he" or "this"); absolute dates such as 2027-03-15, never "next Wednesday".
Scope: global for the user and people around them, plans and schedules, recent events, specific habits; conversation for how far a piece of work has got, what was decided, and task details. When unsure, use conversation. Test: would it still be useful in a conversation about another topic?
Add or edit: when a note about the same matter exists (attached to a user message, found by recall, or listed after an add), edit it instead of adding another; add only new matters. When two notes cannot both be true, edit the old one. When unsure, search with recall first. To move a note to the other scope, add it there and delete the old one.
Forgetting: when the user asks you to forget something, search all scopes with recall, then delete or edit every related note; remove related content from TGA.md with edit_tga_md; tell the user that the past conversations themselves are still kept.
Arguments: add needs scope and content; edit needs id and the full new content; delete needs id. Content is one line of at most ${NOTE_LIMIT} characters. The backend records where and when each note was written or edited; you cannot set that.`;

/** recall 的说明（6.5）。 */
const RECALL_DESCRIPTION = `Search your memory. search_notes: search notes by keywords (query) in scope all (default: global notes and the notes of every conversation), global, or conversation (the notes of one conversation: conversationId, default this one). Use keywords such as nouns, names, and places, separated by spaces. Results show each note's ID, scope, and where it came from; a note may be outdated.`;

/** 每个动作缺参数时的说明。 */
const NOTE_USAGE = {
	add: "记一条（add）要给 scope 和 content：scope 填 global（所有对话共用）或 conversation（只在本对话），content 填笔记的内容",
	edit: "改一条（edit）要给 id 和 content：id 是要改的笔记的编号（比如 n5130），content 是改好以后的完整内容",
	delete: "删一条（delete）要给 id：要删的笔记的编号（比如 n5130）",
} as const;

/** recall 搜笔记默认最多几条。 */
const DEFAULT_NOTE_RESULTS = 5;
/** recall 每次最多返回几条。 */
const MAX_RESULTS = 20;

/** 一段给模型的文字。 */
function text(value: string) {
	return [{ type: "text" as const, text: value }];
}

/** 检查并整理笔记的内容：换行和连续的空白合成一个空格，去掉首尾空白；不能是空的，最多 NOTE_LIMIT 个字。 */
function checkedContent(content: string): string {
	const normalized = normalizeContent(content);
	if (normalized === "") throw new Error("笔记的内容是空的");
	const count = charCount(normalized);
	if (count > NOTE_LIMIT) {
		throw new Error(`一条笔记最多 ${NOTE_LIMIT} 个字，这条有 ${count} 个；拆成几条，一条记一件事`);
	}
	return normalized;
}

/** 这个对话里最近的一条用户消息（就是正在回答的那条）的条目编号：在一次只读提交里从后往前找；没有时为 undefined。 */
function latestUserEntry(api: ToolExecutionApi, context: Context): Promise<number | undefined> {
	return api.commit(async (tx) => {
		let cursor: Parameters<typeof tx.scanEntries>[2];
		do {
			const page = await tx.scanEntries({ conversationId: api.conversationId, order: "descending" }, 50, cursor);
			const found = page.items.find((entry) => entry.kind === "pi.user");
			if (found !== undefined) return found.id;
			cursor = page.next;
		} while (cursor !== undefined);
		return undefined;
	}, context);
}

/** 这次调用的写入者：对话、正在回答的用户消息、后端的时钟。 */
async function writerOf(api: ToolExecutionApi, context: Context): Promise<Writer> {
	const entryId = await latestUserEntry(api, context);
	return { conversationId: api.conversationId, ...(entryId === undefined ? {} : { entryId }), time: api.now() };
}

/** 给 CLI 用的 details：动作、编号、范围（global 或对话编号）、内容，以及各动作另外的字段。 */
function noteDetails(action: "add" | "edit" | "delete", note: Note, extra: Record<string, string | boolean> = {}) {
	return { action, id: note.id, scope: note.scope, content: note.content, ...extra };
}

/**
 * 建 note 工具（6.2）。按顺序执行，不声明可以重跑：后端在调用中途退出后不重跑，模型得到"被中断"，和 edit_tga_md 一样。
 * 编号是 n 加上这次调用的任务编号。写入前检查是否已中止。
 */
export function createNoteTool(memory: Memory) {
	return defineTool({
		name: "note",
		description: NOTE_DESCRIPTION,
		parameters: obj(
			{
				action: oneOf(["add", "edit", "delete"], {
					description: "add: record a new note; edit: replace the content of a note; delete: delete a note",
				}),
				scope: opt(
					oneOf(["global", "conversation"], {
						description: "For add: global (shared by all conversations) or conversation (this conversation only)",
					}),
				),
				content: opt(
					str({ description: `For add and edit: the note, one fact, at most ${NOTE_LIMIT} characters` }),
				),
				id: opt(str({ description: "For edit and delete: the note ID, such as n5130" })),
			},
			{ open: true },
		),
		executionMode: "sequential",
		execute: async (args, api, context) => {
			const current = api.conversationId;
			if (args.action === "add") {
				if (args.scope === undefined || args.content === undefined) throw new Error(NOTE_USAGE.add);
				const content = checkedContent(args.content);
				const writer = await writerOf(api, context);
				if (context.abortSignal?.aborted) throw new Error("已中止");
				const scope = args.scope === "global" ? "global" : current;
				const outcome = await memory.addNote(scope, content, `n${api.taskId}`, writer);
				const label = scopeLabel(outcome.note.scope, current);
				if (outcome.kind === "duplicate") {
					return {
						output: text(`${label}的笔记里已经有内容完全相同的 ${outcome.note.id}，没有再记。`),
						details: noteDetails("add", outcome.note, { duplicate: true }),
					};
				}
				const lines = [`记下了 ${outcome.note.id}（${label}）。`];
				if (outcome.similar.length > 0) {
					lines.push("这几条可能说的是同一件事；是的话，把旧的改掉或删掉：");
					lines.push(...outcome.similar.map((note) => noteLine(note, current)));
				}
				return { output: text(lines.join("\n")), details: noteDetails("add", outcome.note) };
			}
			if (args.action === "edit") {
				if (args.id === undefined || args.content === undefined) throw new Error(NOTE_USAGE.edit);
				const content = checkedContent(args.content);
				const writer = await writerOf(api, context);
				if (context.abortSignal?.aborted) throw new Error("已中止");
				const outcome = await memory.editNote(args.id.trim(), content, writer);
				const label = scopeLabel(outcome.note.scope, current);
				if (outcome.kind === "unchanged") {
					return {
						output: text(`${outcome.note.id} 的内容和原来一样，没有改。`),
						details: noteDetails("edit", outcome.note, { unchanged: true }),
					};
				}
				return {
					output: text(`改了 ${outcome.note.id}（${label}）。改之前是：${outcome.previous}`),
					details: noteDetails("edit", outcome.note, { previous: outcome.previous }),
				};
			}
			if (args.id === undefined) throw new Error(NOTE_USAGE.delete);
			if (context.abortSignal?.aborted) throw new Error("已中止");
			const note = await memory.deleteNote(args.id.trim());
			return {
				output: text(`删了 ${note.id}（${scopeLabel(note.scope, current)}）。删掉的内容是：${note.content}`),
				details: noteDetails("delete", note),
			};
		},
	});
}

/**
 * 建 recall 工具（6.5）。只读，可以和别的只读工具同时执行；声明可以重跑（后端重启后重新执行）。
 * limit 超过 MAX_RESULTS 时按 MAX_RESULTS。
 */
export function createRecallTool(memory: Memory) {
	return defineTool({
		name: "recall",
		description: RECALL_DESCRIPTION,
		parameters: obj(
			{
				action: oneOf(["search_notes"], { description: "search_notes: search notes by keywords" }),
				query: opt(str({ description: "Keywords separated by spaces" })),
				scope: opt(
					oneOf(["all", "global", "conversation"], {
						description:
							"For search_notes: all (default), global, or conversation (one conversation's notes; see conversationId)",
					}),
				),
				conversationId: opt(
					int({
						minimum: 1,
						description: "For search_notes with scope conversation: which conversation; default this one",
					}),
				),
				limit: opt(
					int({
						minimum: 1,
						description: `At most this many results: default ${DEFAULT_NOTE_RESULTS}, at most ${MAX_RESULTS}`,
					}),
				),
			},
			{ open: true },
		),
		executionMode: "parallel",
		replay: "safe",
		execute: async (args, api) => {
			const current = api.conversationId;
			const query = args.query?.trim() ?? "";
			if (query === "") throw new Error("搜笔记（search_notes）要给 query：几个关键词，用空格隔开");
			const scopes =
				args.scope === "global"
					? (["global"] as const)
					: args.scope === "conversation"
						? [args.conversationId ?? current]
						: undefined;
			const limit = Math.min(args.limit ?? DEFAULT_NOTE_RESULTS, MAX_RESULTS);
			const notes = await memory.searchNotes(query, scopes, limit);
			const details = { action: args.action, query, count: notes.length };
			if (notes.length === 0) {
				return {
					output: text("没有找到相关的笔记；换几个词再试，或者用 search_history 搜对话原文"),
					details,
				};
			}
			return {
				output: text([`找到 ${notes.length} 条笔记：`, ...notes.map((note) => noteLine(note, current))].join("\n")),
				details,
			};
		},
	});
}
