// 单独检查提取阶段，仍从正式的范围选择和提交记录读取原话，不触发写入。
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { type Extraction, extractCandidates } from "../../src/server/dreaming/extract.ts";
import { selectRanges } from "../../src/server/dreaming/source.ts";
import { DreamingDoc } from "../../src/server/dreaming/state.ts";
import type { Server } from "../../src/server/serve.ts";

/** 测试自己打开提交记录的读取连接，不给后端增加单步执行入口。 */
export async function extractForTest({ harness }: Server, dataDir: string, models: Models): Promise<Extraction> {
	const state = await harness.snapshot(DreamingDoc, ctx);
	if (!state?.model) return { candidates: [], completed: [], failures: [], usage: [], messages: 0 };
	const ranges = await harness.commit((tx) => selectRanges(tx, state.positions, state.pending?.ranges), ctx);
	const storage = await openNodeSqliteStorage(join(dataDir, "tga.db"));
	try {
		return await extractCandidates(
			{ harness, scan: storage.scanSubmissions.bind(storage), models, dataDir, now: Date.now },
			ctx,
			{ model: state.model, ranges },
		);
	} finally {
		await storage.close(ctx);
	}
}
