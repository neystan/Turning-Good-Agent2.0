// 每轮只追加一行简报。记录次数、用量和成功写入的数量，不带材料或厂商原始报错。
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import type { Usage } from "@earendil-works/pi-ai";

export type Counts = { added: number; edited: number; deleted: number };

/** 建一份可以随运行断点一起提交的计数。 */
export function totals() {
	return {
		messages: 0,
		candidates: 0,
		notes: { added: 0, edited: 0, deleted: 0 },
		tgaMd: { added: 0, edited: 0, deleted: 0 },
		droppedBatches: 0,
		modelCalls: 0,
		inputTokens: 0,
		outputTokens: 0,
		estimatedCostUsd: 0 as number | null,
		incompleteUsage: false,
	};
}
export type Totals = ReturnType<typeof totals>;

/** 缓存读写算输入。自定义厂商未定价和异常响应缺用量时不能算作免费。 */
export function countUsage(sum: Totals, items: (Usage | undefined)[]) {
	for (const item of items) {
		sum.modelCalls++;
		if (!item) {
			sum.incompleteUsage = true;
			continue;
		}
		const input = item.input + item.cacheRead + item.cacheWrite;
		if (!Number.isFinite(input + item.output) || input + item.output <= 0) sum.incompleteUsage = true;
		else {
			sum.inputTokens += input;
			sum.outputTokens += item.output;
		}
		if (item.cost.total > 0 && sum.estimatedCostUsd !== null) sum.estimatedCostUsd += item.cost.total;
		else sum.estimatedCostUsd = null;
	}
	if (sum.incompleteUsage) sum.estimatedCostUsd = null;
}

export type Report = Totals & {
	runId: string;
	startedAt: string;
	endedAt: string;
	status: "completed" | "idle" | "partial" | "failed";
	conversations: number;
	failedBatches: number;
	reason?: string;
};

/** 只读末尾，修复上次中断写到一半的行。完整但缺换行的记录补换行，已写过同一轮则不再追加。 */
export async function appendReport(dataDir: string, report: Report) {
	const handle = await open(join(dataDir, "dreaming.jsonl"), constants.O_RDWR | constants.O_CREAT, 0o600);
	try {
		const { size } = await handle.stat();
		const tail = Buffer.alloc(Math.min(size, 8192));
		await handle.read(tail, 0, tail.length, size - tail.length);
		let end = size;
		const at = tail.lastIndexOf(10);
		const partial = tail.subarray(at + 1);
		/** 同一时间只有一轮写入。定位到末尾再写，Windows 的只追加句柄无法截掉残行。 */
		async function append(text: string) {
			const bytes = Buffer.from(text);
			let written = 0;
			while (written < bytes.length) {
				const part = await handle.write(bytes, written, bytes.length - written, end);
				if (!part.bytesWritten) throw new Error("简报未能写入");
				written += part.bytesWritten;
				end += part.bytesWritten;
			}
		}
		/** 末行可能在任意一个字节中断。 */
		function id(line: Buffer) {
			try {
				return JSON.parse(line.toString()).runId as unknown;
			} catch {
				return undefined;
			}
		}
		const previous = tail.subarray(0, Math.max(0, at));
		let last = id(previous.subarray(previous.lastIndexOf(10) + 1));
		if (partial.length) {
			const current = id(partial);
			if (typeof current === "string") {
				await append("\n");
				last = current;
			} else {
				end -= partial.length;
				await handle.truncate(end);
			}
		}
		if (last !== report.runId) await append(`${JSON.stringify(report)}\n`);
		await handle.sync();
	} finally {
		await handle.close();
	}
}
