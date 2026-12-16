// 一次唤醒固定一个模型和各主对话的截止点。模型等待不占事务或文件队列。
import type { Context } from "@earendil-works/chord";
import type { Harness, TaskRuntime } from "@earendil-works/pi-durable";
import type { Memory } from "../memory/memory.ts";
import type { ScanSubmissions } from "../storage.ts";
import { errorCode } from "../text-file.ts";
import { type Candidate, extractCandidates } from "./extract.ts";
import { planChanges } from "./plan.ts";
import { appendReport, countUsage, totals } from "./report.ts";
import { type Range, selectRanges } from "./source.ts";
import { DreamingDoc, type Run } from "./state.ts";
import { type Intent, profileWritten, StalePlan, writeBatch } from "./write.ts";

/** 整理要用的后端服务：Harness、存储的提交记录、数据目录和记忆。定义整理任务时交给它（task.ts 的 dreamingTask()）。 */
export type Services = { harness: Harness; scan: ScanSubmissions; dataDir: string; memory: Memory };
export type Checkpoint = { phase: "wait"; due: number } | { phase: "wake"; due: number };
const MAX_ATTEMPTS = 3;
type Runtime = TaskRuntime<{ firstDue: number }, Checkpoint, null, object>;

/** 关闭整理拦下了还没保存清单的方案。移出当前批次，不算文件冲突或单项失败。 */
class DreamingDisabled extends Error {}

/** 一轮只给候选分配一次编号。上轮未完成的批次先编号，保留它们的分组。 */
async function begin(runtime: Runtime, due: number, context: Context): Promise<Run | undefined> {
	const state = await runtime.snapshot(DreamingDoc, context);
	if (state?.active) {
		const run = structuredClone(state.active);
		// 上一次可能停在厂商已接收请求、用量还没提交之间。
		if (!run.writing && !run.stopped && (run.ranges.length || run.groups.length)) {
			run.sum.incompleteUsage = true;
			run.sum.estimatedCostUsd = null;
		}
		return run;
	}
	if (!state?.model) return;
	let ranges: Range[] = [];
	const groups = structuredClone(state.pending?.groups ?? []);
	let serial = 0;
	for (const group of groups) for (const item of group) item.id = `c${++serial}`;
	await runtime.commit(async (tx) => {
		ranges = await selectRanges(tx, state.positions, state.pending?.ranges);
		return undefined;
	}, context);
	const conversations = new Set([...ranges, ...groups.flat()].map((r) => r.conversationId)).size;
	return {
		id: `d${runtime.taskId}-${due}`,
		model: state.model,
		epoch: state.epoch ?? 0,
		startedAt: runtime.now(),
		conversations,
		serial,
		ranges,
		groups,
		failed: { ranges: [], groups: [] },
		sum: totals(),
		done: 0,
	};
}

/** 将已确认写入的改动计一次，恢复时也走这里。 */
function applied(run: Run, intent: Intent) {
	for (const key of ["added", "edited", "deleted"] as const) {
		run.sum.notes[key] += intent.notes[key];
		run.sum.tgaMd[key] += intent.tgaMd[key];
	}
	run.done++;
}

/** 成功和失败都从当前队列移出。失败的原批单独保留到下次，不能因后续批次成功而丢掉。 */
function removeBatch(run: Run, items: Candidate[]) {
	const ids = new Set(items.map((c) => c.id));
	run.groups[0] = run.groups[0].filter((c) => !ids.has(c.id));
	if (!run.groups[0].length) run.groups.shift();
}

/**
 * 所有断点和进度走任务的同一条提交队列，保存期间别的客户端仍可换下一轮的模型。services 是定义整理任务时交进来的，
 * 不经钩子取：钩子只在任务所在对话选用的扩展里找，整理任务挂在 Router（#1）名下，Router 不选用 TGA 扩展。
 */
export async function runDreaming(
	runtime: Runtime,
	due: number,
	context: Context,
	nextWake: (after: number) => number,
	services: Services,
) {
	const { harness, scan, dataDir, memory } = services;
	const models = runtime.models;
	// 交给模型请求的时间和后台时钟一致。
	const now = () => runtime.now();
	const current = await begin(runtime, due, context);
	if (!current) {
		const next = nextWake(Math.max(now(), due));
		await runtime.sleepUntil(next, { phase: "wake", due: next }, context);
		return;
	}
	const run = current;
	/** 在纠正或网络重试前也检查，关闭后不再发起新请求。 */
	async function enabled() {
		const state = await runtime.snapshot(DreamingDoc, context);
		return !!state?.model && (state.epoch ?? 0) === run.epoch;
	}
	const saved = await runtime.snapshot(DreamingDoc, context);
	let profile = structuredClone(saved?.profile ?? { lines: [], spans: [] });
	let lastNote = saved?.lastNote ?? 0;
	/** 第一次保存时把整轮范围和阅读进度一起提交。未处理的原话只从断点或待办读取。 */
	async function save() {
		await runtime.commit(async (tx) => {
			const state = await tx.doc(DreamingDoc);
			if ((state.epoch ?? 0) !== run.epoch) {
				fail("已关闭记忆整理", true);
				if (!state.active?.writing) {
					if (run.writing) throw new DreamingDisabled();
					return undefined;
				}
			}
			if (!state.active) {
				for (const range of run.ranges)
					state.positions[range.conversationId] = Math.max(
						state.positions[range.conversationId] ?? 0,
						range.through,
					);
				delete state.pending;
			}
			state.active = structuredClone(run);
			if (lastNote) state.lastNote = lastNote;
			if (profile.spans.length) state.profile = structuredClone(profile);
			else delete state.profile;
			return undefined;
		}, context);
	}
	/** 报告只记程序自己的短原因。 */
	function fail(reason: string, stop = false) {
		if (stop || !run.reason) run.reason = reason;
		if (stop) run.stopped = true;
	}
	/** 只给真正处理失败的批次计次。重试分批时各子批沿用原来的次数。 */
	function failedGroup(candidates: Candidate[], reason: string) {
		const attempts = (candidates[0].attempts ?? 0) + 1;
		if (attempts >= MAX_ATTEMPTS) run.sum.droppedBatches++;
		else run.failed.groups.push(candidates.map((c) => ({ ...c, attempts })));
		fail(reason);
	}
	/**
	 * 整批因冲突放弃时，清单里档案那一步已经写成的，保留它的来源，只计档案的修改；这批的候选照旧留到下次重新判断。
	 * 不然已经生效的档案文字追不到依据（全仓审阅第 6 项）。还没保存清单（没开始写）时没有可保留的。
	 */
	async function keepWrittenProfile(intent: Intent | undefined) {
		if (!intent || !(await profileWritten(dataDir, intent))) return;
		profile = intent.profile;
		for (const key of ["added", "edited", "deleted"] as const) run.sum.tgaMd[key] += intent.tgaMd[key];
	}
	await save();
	if (run.writing) {
		const { intent, candidates } = run.writing;
		try {
			await writeBatch(memory, dataDir, intent, runtime.signal);
			profile = intent.profile;
			applied(run, intent);
		} catch (error) {
			if (!(error instanceof StalePlan)) throw error;
			await keepWrittenProfile(intent);
			failedGroup(candidates, "文件已被更改，需重新判断");
		}
		removeBatch(run, candidates);
		delete run.writing;
		await save();
	}

	/** 处理每一批后立刻保存。取下一批的旧笔记前，上一批已写完并更新索引。 */
	async function organize() {
		while (run.groups.length && !run.stopped) {
			for await (const result of planChanges(
				{ dataDir, memory, models, model: run.model, now, enabled },
				run.groups[0],
				context,
			)) {
				countUsage(run.sum, result.usage);
				if (result.kind === "stop") {
					fail(result.reason, true);
					await save();
					break;
				}
				const { candidates } = result;
				if (result.kind === "failed") {
					failedGroup(candidates, result.reason);
				} else if (result.kind === "ok") {
					try {
						const intent = await writeBatch(
							memory,
							dataDir,
							{
								batch: result,
								lastNote,
								now: now(),
								profile,
								// 先提交编号和前后摘要，再允许第一次改名。
								async save(intent) {
									lastNote = intent.lastNote;
									run.writing = { intent, candidates };
									await save();
								},
							},
							runtime.signal,
						);
						profile = intent.profile;
						applied(run, intent);
					} catch (error) {
						runtime.signal.throwIfAborted();
						if (error instanceof StalePlan) {
							await keepWrittenProfile(run.writing?.intent);
							failedGroup(candidates, "文件已被更改，需重新判断");
						} else if (!(error instanceof DreamingDisabled)) {
							// 已开始写入时必须沿用清单恢复，不能丢下半批文件重新请求模型。
							if (run.writing) throw error;
							runtime.report(new Error(`记忆整理准备写入失败（${errorCode(error)}）`));
							failedGroup(candidates, "准备写入记忆失败");
						}
					}
				}
				removeBatch(run, candidates);
				delete run.writing;
				await save();
				if (run.stopped) break;
			}
		}
	}
	// 先处理上轮遗留批次；重启时已经提取的新候选仍需与其余对话一起分组。
	if (!run.sum.candidates) await organize();
	while (run.ranges.length && !run.stopped) {
		const range = run.ranges[0];
		const result = await extractCandidates({ harness, scan, dataDir, models, now, enabled }, context, {
			model: run.model,
			ranges: [range],
		});
		countUsage(run.sum, result.usage);
		run.sum.messages += result.messages;
		run.sum.candidates += result.candidates.length;
		if (result.completed.length && !result.candidates.length) run.done++;
		if (result.candidates.length) {
			run.groups[0] ??= [];
			const group = run.groups[0];
			for (const item of result.candidates) group.push({ ...item, id: `c${++run.serial}` });
		}
		for (const { reason, ...failed } of result.failures) {
			if ((failed.attempts ?? 0) >= MAX_ATTEMPTS) run.sum.droppedBatches++;
			else run.failed.ranges.push(failed);
			fail(reason);
		}
		if (result.stopped) fail(result.stopped, true);
		run.ranges.shift();
		await save();
	}
	await organize();
	const pending = { ranges: [...run.failed.ranges, ...run.ranges], groups: [...run.failed.groups, ...run.groups] };
	const remaining = pending.ranges.length + pending.groups.length;
	const failedBatches = remaining + run.sum.droppedBatches;
	const status = failedBatches
		? run.done
			? "partial"
			: "failed"
		: run.sum.messages || run.sum.modelCalls
			? "completed"
			: "idle";
	await appendReport(dataDir, {
		...run.sum,
		runId: run.id,
		startedAt: new Date(run.startedAt).toISOString(),
		endedAt: new Date(now()).toISOString(),
		conversations: run.conversations,
		status,
		failedBatches,
		...(run.reason ? { reason: run.reason } : {}),
	});
	const next = nextWake(Math.max(now(), due));
	await runtime.commit(async (tx) => {
		const state = await tx.doc(DreamingDoc);
		delete state.active;
		if (remaining && (state.epoch ?? 0) === run.epoch) state.pending = pending;
		return { status: "sleeping", until: next, checkpoint: { phase: "wake", due: next } };
	}, context);
}
