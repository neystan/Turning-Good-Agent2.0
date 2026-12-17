// 先校验整批，算出最终归属和 TGA.md 全文。这里不接触文件系统。
import { arr, compile, lit, obj, oneOf, opt, type Static, str, union } from "@earendil-works/pi-schema";
import { charCount } from "../../shared/text.ts";
import { checkedContent, type Note, type NoteScope } from "../memory/notes.ts";
import { toLf } from "../text-file.ts";
import { applyTgaMdEdits, TGA_MD_LIMIT, type TgaMdEdit } from "../tga-md.ts";
import type { Candidate } from "./extract.ts";

const from = arr(str({ minLength: 1 }), { minItems: 1 });
const scope = oneOf(["global", "conversation"]);
const Change = union([
	obj({ action: lit("add"), from, scope, content: str() }),
	obj({ action: lit("edit"), id: str(), from, scope: opt(scope), content: opt(str()) }),
	obj({ action: lit("delete"), id: str() }),
]);
const validator = compile(
	obj({
		tgaMdEdits: arr(obj({ from, oldText: str(), newText: str() })),
		notes: arr(Change),
	}),
);

/** 给写入步骤的操作。对话范围已经解析成真实编号，模型无权指定它。 */
type NoteChange =
	| { action: "delete"; id: string }
	| { action: "edit"; id: string; scope: NoteScope; from: string[]; content: string }
	| { action: "add"; scope: NoteScope; from: string[]; content: string };
export type Plan = { tgaMdEdits: (TgaMdEdit & { from: string[] })[]; nextTgaMd: string; notes: NoteChange[] };

/** 找唯一的用户二级标题。跳过围栏代码里的示例，下划线式标题也能结束这一节。 */
export function userSection(text: string) {
	const headings: { start: number; level: number; title: string }[] = [];
	let fence = "";
	let offset = 0;
	let previous = "";
	for (const line of text.split("\n")) {
		const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
		if (fence) {
			if (marker?.[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = "";
			previous = "";
		} else if (marker) {
			fence = marker;
			previous = "";
		} else {
			const hashes = /^ {0,3}(#{1,6})(?:[ \t]|$)/.exec(line)?.[1];
			if (hashes) headings.push({ start: offset, level: hashes.length, title: line });
			else if (previous.trim() && /^ {0,3}(?:=+|-+)[ \t]*$/.test(line)) {
				headings.push({
					start: offset - previous.length - 1,
					level: line.includes("=") ? 1 : 2,
					title: `${previous}\n${line}`,
				});
			}
			previous = hashes ? "" : line;
		}
		offset += line.length + 1;
	}
	const users = headings.filter((h) => /^##[ \t]+用户(?:[ \t]+#+)?$/.test(h.title.trim()));
	if (users.length !== 1) throw new Error("找不到唯一的用户标题");
	const { start } = users[0];
	const end = headings.find((h) => h.start > start && h.level <= 2)?.start ?? text.length;
	return { start, end, headings: headings.map((h) => h.title), prefix: text.slice(0, start), suffix: text.slice(end) };
}

/** 复用日常精确替换，额外核对替换位置和替换后的结构，防止拼接文字产生新标题。 */
function editUser(text: string, edits: readonly TgaMdEdit[]): string {
	if (!edits.length) return text;
	const next = applyTgaMdEdits(text, edits);
	if (charCount(next) > TGA_MD_LIMIT && charCount(next) >= charCount(text)) throw new Error("超长档案只能缩短");
	const after = userSection(next);
	const before = text.trim() ? userSection(text) : undefined;
	if (before) {
		for (const edit of edits) {
			const start = text.indexOf(edit.oldText);
			if (start < before.start || start + edit.oldText.length > before.end) throw new Error("替换超出用户部分");
		}
		if (
			before.prefix !== after.prefix ||
			before.suffix !== after.suffix ||
			before.headings.join("\n") !== after.headings.join("\n")
		)
			throw new Error("用户部分以外或标题发生了变化");
	} else if (after.prefix.trim() || after.headings.length !== 1) throw new Error("空文件只能建立用户部分");
	return next;
}

/** 新增独享或从全局移入时，必须能从候选唯一确定目标。已有独享笔记保留原对话。 */
function target(
	change: Exclude<Static<typeof Change>, { action: "delete" }>,
	prior: Note | undefined,
	candidates: ReadonlyMap<string, Candidate>,
): NoteScope {
	if (change.scope === "global") return "global";
	if (prior && (change.scope === undefined || prior.scope !== "global")) return prior.scope;
	const ids = new Set(change.from.flatMap((id) => candidates.get(id)?.conversationId ?? []));
	if (ids.size !== 1) throw new Error("无法确定独享笔记属于哪个对话");
	return [...ids][0];
}

/** 只接受本批的编号。来源按改前的候选和旧笔记检查，允许先删后增和同一来源拆成多条。 */
export function validatePlan(
	value: unknown,
	tgaMd: string,
	candidates: readonly Candidate[],
	notes: readonly Note[],
): Plan {
	if (!validator.check(value)) throw new Error("修改方案格式不对");
	const proposed = new Map(candidates.map((c) => [c.id, c]));
	const previous = new Map(notes.map((n) => [n.id, n]));
	const changed = new Set<string>();
	/** 去掉重复来源，拒绝模型编造或从其他批次带过来的编号。 */
	function sources(ids: string[]) {
		if (ids.some((id) => !proposed.has(id) && !previous.has(id))) throw new Error("来源不在本批");
		return [...new Set(ids)];
	}
	const tgaMdEdits = value.tgaMdEdits.map((edit) => ({
		from: sources(edit.from),
		oldText: toLf(edit.oldText),
		newText: toLf(edit.newText),
	}));
	const nextTgaMd = editUser(tgaMd, tgaMdEdits);
	const actions: NoteChange[] = [];
	for (const change of value.notes) {
		if (change.action === "add") {
			actions.push({
				action: "add",
				from: sources(change.from),
				content: checkedContent(change.content),
				scope: target(change, undefined, proposed),
			});
			continue;
		}
		const prior = previous.get(change.id);
		if (!prior || changed.has(change.id)) throw new Error("旧笔记不在本批或操作冲突");
		changed.add(change.id);
		if (change.action === "delete") {
			actions.push(change);
			continue;
		}
		if (change.content === undefined && change.scope === undefined) throw new Error("修改必须提供正文或范围");
		actions.push({
			action: "edit",
			id: prior.id,
			from: sources(change.from),
			content: change.content === undefined ? prior.content : checkedContent(change.content),
			scope: target(change, prior, proposed),
		});
	}
	return { tgaMdEdits, nextTgaMd, notes: actions };
}
