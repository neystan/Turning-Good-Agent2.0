// 记忆的两个工具（阶段文档 B-5 的 6.2、6.5）和系统提示片段 memory（6.6）：
// note 记、改、删笔记；recall 找记忆。说明用英文（和 edit_tga_md 一样），给模型的结果和报错用中文。
import type { Context } from "@earendil-works/chord";
import { type ConversationId, defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { shownTitle } from "../router/worker.ts";
import type { ReadCommit, TitleFor } from "./history.ts";
import type { Memory, Writer } from "./memory.ts";
import { checkedContent, NOTE_LIMIT, type Note, noteLine, scopeLabel } from "./notes.ts";

/** 系统提示片段 memory 的全文（6.6），两种模式一样。 */
export const MEMORY_SECTION =
	'笔记：除了 TGA.md，你还有笔记，一条记一件事，分全局（所有对话共用）和对话独享两种。用户每条消息的后面，可能附着几条后端根据这句话自动找到的笔记，开头一行是"（以下是根据这句话自动找到的笔记……）"，那不是用户说的话。用 note 记、改、删笔记；用 recall 搜笔记、搜以前所有对话里说过的话、看某条消息的前后文。自动附上的笔记只是已有记忆的一部分。附上的不够，或者用户提到以前的事时，先用 recall 搜笔记，必要时再搜历史对话。当用户询问自己的历史信息，而当前材料不足以回答时，未经搜索，不要声称没有记录、用户没有提过或自己不记得。';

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
const RECALL_DESCRIPTION = `Search your memory.
search_notes: search notes by keywords (query) in scope all (default: global notes and the notes of every conversation), global, or conversation (the notes of one conversation: conversationId, default this one).
search_history: search what the user and you said in all past conversations (query; conversationId limits it to one conversation). Each result shows the conversation, the entry ID, the time, who said it, and a snippet.
read_history: read the messages before and after one message (entryId, with before and after, default 5 each). Entry IDs come from search_history results and from note sources.
Use keywords such as nouns, names, and places, separated by spaces. When the attached notes are not enough or the user mentions something from before, search notes first, then search_history and read_history. What you find was said or written at the time and may be outdated.`;

/** 每个动作缺参数时的说明。 */
const NOTE_USAGE = {
	add: "记一条（add）要给 scope 和 content：scope 填 global（所有对话共用）或 conversation（只在本对话），content 填笔记的内容",
	edit: "改一条（edit）要给 id 和 content：id 是要改的笔记的编号（比如 n5130），content 是改好以后的完整内容",
	delete: "删一条（delete）要给 id：要删的笔记的编号（比如 n5130）",
} as const;

/** recall 搜笔记默认最多几条。 */
const DEFAULT_NOTE_RESULTS = 5;
/** recall 搜对话默认最多几条。 */
const DEFAULT_HISTORY_RESULTS = 10;
/** recall 每次最多返回几条。 */
const MAX_RESULTS = 20;
/** 看前后文时默认往前、往后各几条消息，最多几条。 */
const DEFAULT_AROUND = 5;
const MAX_AROUND = 20;

/** 一段给模型的文字。 */
function text(value: string) {
	return [{ type: "text" as const, text: value }];
}

/**
 * 这个对话里最近的一条用户消息（就是正在回答的那条）的条目编号：在一次只读提交里从后往前找；没有时为 undefined。
 * 定时任务记"建它时正在回答的那条消息"也用它（schedule/tool.ts）。
 */
export function latestUserEntry(api: ToolExecutionApi, context: Context): Promise<number | undefined> {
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
					lines.push("这几条可能说的是同一件事；是的话，把旧的改掉或删掉；不是就不用理会，也不用告诉用户：");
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
 * 建 recall 工具（6.5）：搜笔记、搜对话、看前后文。只读，可以和别的只读工具同时执行；声明可以重跑（后端重启后重新执行）。
 * limit、before、after 超过上限时按上限。读条目都用这次调用的只读提交（api.commit）。
 */
export function createRecallTool(memory: Memory) {
	return defineTool({
		name: "recall",
		description: RECALL_DESCRIPTION,
		parameters: obj(
			{
				action: oneOf(["search_notes", "search_history", "read_history"], {
					description:
						"search_notes: search notes; search_history: search what was said in past conversations; read_history: read the messages around one message",
				}),
				query: opt(str({ description: "For search_notes and search_history: keywords separated by spaces" })),
				scope: opt(
					oneOf(["all", "global", "conversation"], {
						description:
							"For search_notes: all (default), global, or conversation (one conversation's notes; see conversationId)",
					}),
				),
				conversationId: opt(
					int({
						minimum: 1,
						description:
							"For search_notes with scope conversation: whose notes, default this conversation. For search_history: search only this conversation",
					}),
				),
				limit: opt(
					int({
						minimum: 1,
						description: `At most this many results: default ${DEFAULT_NOTE_RESULTS} notes or ${DEFAULT_HISTORY_RESULTS} messages, at most ${MAX_RESULTS}`,
					}),
				),
				entryId: opt(
					int({
						minimum: 1,
						description:
							"For read_history: the entry ID of a message, from search_history results or a note's source",
					}),
				),
				before: opt(
					int({
						minimum: 0,
						description: `For read_history: how many messages before it, default ${DEFAULT_AROUND}, at most ${MAX_AROUND}`,
					}),
				),
				after: opt(
					int({
						minimum: 0,
						description: `For read_history: how many messages after it, default ${DEFAULT_AROUND}, at most ${MAX_AROUND}`,
					}),
				),
			},
			{ open: true },
		),
		executionMode: "parallel",
		replay: "safe",
		execute: async (args, api, context) => {
			const current = api.conversationId;
			const read: ReadCommit = (work) => api.commit(work, context);
			// 结果里对话的标题和 /list、卡片的一样（阶段文档 C-2 的 6.4）：#1 写 Router，Router 起过标题的 worker 用那个标题。
			const titleFor: TitleFor = (id, fallback) => shownTitle(api, id as ConversationId, fallback, context);
			if (args.action === "read_history") {
				if (args.entryId === undefined) {
					throw new Error(
						"看前后文（read_history）要给 entryId：一条消息的条目编号，搜对话的结果和笔记的来源里都有",
					);
				}
				const before = Math.min(args.before ?? DEFAULT_AROUND, MAX_AROUND);
				const after = Math.min(args.after ?? DEFAULT_AROUND, MAX_AROUND);
				const stretch = await memory.readHistory(read, args.entryId, before, after, titleFor);
				return {
					output: text(stretch.text),
					details: {
						action: args.action,
						entryId: args.entryId,
						conversationId: stretch.conversationId,
						from: stretch.from,
						to: stretch.to,
						count: stretch.count,
					},
				};
			}
			const query = args.query?.trim() ?? "";
			if (args.action === "search_history") {
				if (query === "") throw new Error("搜对话（search_history）要给 query：几个关键词，用空格隔开");
				const limit = Math.min(args.limit ?? DEFAULT_HISTORY_RESULTS, MAX_RESULTS);
				// 正在回答的这一问和它以后的不返回：它们就是这次的问题本身。
				const asking = await latestUserEntry(api, context);
				const filter = {
					...(args.conversationId === undefined ? {} : { conversationId: args.conversationId }),
					...(asking === undefined ? {} : { cutoff: { conversationId: current, fromEntryId: asking } }),
				};
				const found = await memory.searchHistory(query, filter, limit, read);
				const details = { action: args.action, query, count: found.length };
				if (found.length === 0) {
					return { output: text("没有找到相关的消息；换几个词再试，或者用 search_notes 搜笔记"), details };
				}
				// 每个对话取一次标题，现读：Router 后来改了名，结果里就是新的。
				const titles = new Map<number, string>();
				for (const { message, title } of found) {
					const id = message.conversationId;
					if (!titles.has(id)) titles.set(id, await titleFor(id, title));
				}
				const lines = found.map(
					({ message, when, snippet }, index) =>
						`${index + 1}. 对话 ${message.conversationId}「${titles.get(message.conversationId)}」· 条目 ${message.entryId} · ${when} · ${message.role === "user" ? "用户" : "TGA"}：${snippet}`,
				);
				return { output: text([`找到 ${found.length} 条消息：`, ...lines].join("\n")), details };
			}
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
