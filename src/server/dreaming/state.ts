// 会话级文档和原始对话分开。只留进度、仍需处理的材料、待核对的文件变更和档案来源。
import { defineDoc, type ModelRef } from "@earendil-works/pi-durable";
import type { Candidate } from "./extract.ts";
import type { Totals } from "./report.ts";
import type { Range } from "./source.ts";
import type { Intent, Profile } from "./write.ts";

export type Pending = { ranges: Range[]; groups: Candidate[][] };
export type Run = Pending & {
	id: string;
	epoch: number;
	startedAt: number;
	model: ModelRef;
	conversations: number;
	serial: number;
	sum: Totals;
	failed: Pending;
	reason?: string;
	stopped?: boolean;
	done: number;
	writing?: { intent: Intent; candidates: Candidate[]; retries?: number };
};
type DreamingState = {
	model?: ModelRef;
	/** 每关闭一次就递增，避免旧请求在重新开启后继续提交。 */
	epoch?: number;
	positions: Record<string, number>;
	pending?: Pending;
	active?: Run;
	profile?: Profile;
	lastNote?: number;
};

/** 首次选模型时才创建，读取列表用 snapshot 不会启用整理。 */
export const DreamingDoc = defineDoc<DreamingState>({
	kind: "tga.dreaming",
	version: 1,
	scope: "session",
	initial: () => ({ positions: {} }),
	checkpointWhen: () => true,
});
