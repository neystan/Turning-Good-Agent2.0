// 运行中的模型配置：持有当前的 Models，按需重新读取 models.json，读到写错的文件时继续用上次读成功的那份；
// 添加厂商时改写 models.json。所有读写排队依次进行。
import { randomUUID } from "node:crypto";
import { open, rename, rm } from "node:fs/promises";
import type { Models } from "@earendil-works/pi-ai";
import { type ProviderEntry, parseModels, readModels, withProvider } from "./models.ts";

/** 重新读取的结果：成功时没有 problems；失败时是问题列表，这时用的仍是上次读成功的配置。 */
export type ReloadResult = { readonly problems?: readonly string[] };

/** 添加厂商的结果：成功时 created 表示是不是新加的厂商；models.json 有问题时是问题列表，这时什么都没写。 */
export type AddResult =
	| { readonly ok: true; readonly created: boolean }
	| { readonly ok: false; readonly problems: readonly string[] };

export type ModelConfig = {
	/** 当前的 Models。Harness 每次用到模型时都调用它，所以换上新的以后马上生效；正在进行的请求不受影响。 */
	current(): Models;
	/** 重新读取 models.json：成功时整份换上新的；失败时保留原来的，返回问题列表。 */
	reload(): Promise<ReloadResult>;
	/** 把一个厂商写进 models.json，写好后马上换上新的配置。固定的模型配置没有这一项。 */
	add?(entry: ProviderEntry): Promise<AddResult>;
};

/**
 * 来自 models.json 的模型配置。initial 是启动时读成功的那份。
 * 重新读取失败时写一行日志，附上问题列表；问题只说位置和原因，不带字段的值，所以不会把密钥写进日志。
 * 重新读取和添加排队依次进行：添加要先读出文件再写回，中间不能插进别的读写，否则会丢掉别人的改动，或者换上旧的那份。
 */
export function fileModelConfig(path: string, initial: Models, log: (line: string) => void): ModelConfig {
	let current = initial;
	let queue: Promise<unknown> = Promise.resolve();

	/** 排队执行：前一件做完（不管成败）再开始这一件。 */
	function queued<T>(work: () => Promise<T>): Promise<T> {
		const run = queue.then(work);
		queue = run.catch(() => {});
		return run;
	}

	return {
		current: () => current,
		reload: () =>
			queued(async () => {
				const read = await readModels(path);
				if (read.ok) {
					current = read.models;
					return {};
				}
				const lines = read.problems.map((problem) => `  ${problem}`).join("\n");
				log(`重新读取 models.json 失败，仍在用上次读成功的配置：\n${lines}`);
				return { problems: read.problems };
			}),
		add: (entry) =>
			queued(async (): Promise<AddResult> => {
				const read = await readModels(path);
				if (!read.ok) return { ok: false, problems: read.problems };
				const { json, created } = withProvider(read.json, entry);
				// 写之前按启动时的规则再检查一遍，免得写出一个下次启动不了的文件。
				const next = await parseModels(json);
				if (!next.ok) throw new Error(`要写入的 models.json 没通过检查：${next.problems.join("；")}`);
				await writeAtomically(path, `${JSON.stringify(json, null, 2)}\n`);
				current = next.models;
				return { ok: true, created };
			}),
	};
}

/** 固定的模型配置：不读也不写 models.json，重新读取什么都不做，也不能添加。测试时直接传入假模型用。 */
export function fixedModelConfig(models: Models): ModelConfig {
	return {
		current: () => models,
		reload: async () => ({}),
	};
}

/**
 * 先写到同一目录的临时文件并落盘，再改名替换原文件：任何时候断电，原文件都是完整的。
 * 临时文件只有自己能读写（0600，Windows 上不起作用）。失败时删掉临时文件，再把错误抛出去。
 */
async function writeAtomically(path: string, text: string): Promise<void> {
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		const handle = await open(temp, "wx", 0o600);
		try {
			await handle.writeFile(text);
			await handle.sync();
		} finally {
			await handle.close();
		}
		await rename(temp, path);
	} catch (error) {
		await rm(temp, { force: true });
		throw error;
	}
}
