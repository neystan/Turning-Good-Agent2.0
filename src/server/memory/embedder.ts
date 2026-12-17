// 笔记的向量（阶段文档 B-5b 的 6.1、6.2）：本机的向量模型 multilingual-e5-small 的 8 位量化版，384 维。
// 模型文件由 ensureModelFiles() 准备：不在或校验不对，就从 Hugging Face 的固定版本下载到数据目录的
// models/multilingual-e5-small/，大小和 sha256 都对了才放到位。Embedder 用 Google 原版 sentencepiece 的 WASM 版分词、
// onnxruntime-node 推理（限 1 个线程），一次算一句：8 位量化模型按整批数据定量化比例，成批算和单句算的向量有细微差别。
// 两个库在 Embedder.load() 里才加载：用不到向量时不加载原生库；原生库坏了，也只是加载失败，退回关键词，不连累后端启动。
// onnxruntime-node 的推理在主线程上同步执行，算一句时后端顾不上别的事：耗时随长度涨，所以查询只取前 128 个词块
// （MAX_TOKENS）。加载时主线程一次最多被占几十毫秒（本机实测 52 毫秒），不会长时间卡住。
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { checkAborted } from "../../shared/abort.ts";
import { removeLeftoverTempsIn } from "../../shared/atomic-write.ts";
import { SerialQueue } from "../../shared/serial-queue.ts";
import { errorCode } from "../text-file.ts";

/** 一个模型文件：存在本机的文件名，Hugging Face 上的仓库、提交和仓库里的路径，大小和 sha256。 */
export type ModelFile = {
	readonly name: string;
	readonly repo: string;
	readonly revision: string;
	readonly path: string;
	readonly size: number;
	readonly sha256: string;
};

/** 模型本身（Xenova 转好的 ONNX 文件，8 位量化）。 */
export const MODEL_FILE: ModelFile = {
	name: "model_quantized.onnx",
	repo: "Xenova/multilingual-e5-small",
	revision: "761b726dd34fb83930e26aab4e9ac3899aa1fa78",
	path: "onnx/model_quantized.onnx",
	size: 118_308_185,
	sha256: "f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193",
};

/** 分词用的 sentencepiece 模型（原作者仓库里的原始文件）。 */
export const TOKENIZER_FILE: ModelFile = {
	name: "sentencepiece.bpe.model",
	repo: "intfloat/multilingual-e5-small",
	revision: "614241f622f53c4eeff9890bdc4f31cfecc418b3",
	path: "sentencepiece.bpe.model",
	size: 5_069_051,
	sha256: "cfc8146abe2a0488e9e2a0c56de7952f7c11ab059eca145a0a727afce0db2865",
};

/** 向量模型要的全部文件。 */
export const MODEL_FILES: readonly ModelFile[] = [MODEL_FILE, TOKENIZER_FILE];

/** 模型文件放在数据目录下的这个文件夹。 */
export function modelDir(dataDir: string): string {
	return join(dataDir, "models", "multilingual-e5-small");
}

/** 下载的网址前缀：Hugging Face。不设镜像和代理（服务器能直连）。 */
const HUGGING_FACE = "https://huggingface.co";

/** 下载时超过这么久没收到数据就放弃：连不上、卡住时不一直等。按"多久没动静"算、不按总时长，网慢时大文件也下得完。 */
const IDLE_TIMEOUT_MS = 60_000;

/**
 * 下载的选项：网址前缀和多久没收到数据就放弃（测试时换成本地的 HTTP 服务和很短的时间）；signal 触发时中止下载
 * （后端关闭时：不然正在下的文件会拖住进程退出）。
 */
export type DownloadOptions = {
	readonly baseUrl?: string;
	readonly idleTimeoutMs?: number;
	readonly signal?: AbortSignal;
};

/**
 * 准备好 dir 里的模型文件，返回这次下载了的文件名。dir 不存在时建好，只有自己能进（0700，Windows 上不起作用）；
 * 先删掉上次没下完留下的临时文件（removeLeftoverTempsIn()，删不掉的交给 log）。每个文件：在、而且大小和 sha256
 * 都对就不动，不然从 Hugging Face 的固定版本下载（download()）。有一个准备不好就抛错，说明是哪个文件、什么原因。
 * 要在拿到数据目录的单实例锁以后调用：同一个目录不能有两个后端同时下载。
 */
export async function ensureModelFiles(
	dir: string,
	files: readonly ModelFile[],
	log: (line: string) => void,
	options: DownloadOptions = {},
): Promise<string[]> {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await removeLeftoverTempsIn(dir, log);
	const downloaded: string[] = [];
	for (const file of files) {
		const target = join(dir, file.name);
		if (await isIntact(target, file)) continue;
		await download(file, target, options);
		downloaded.push(file.name);
	}
	return downloaded;
}

/** path 上的文件在，而且大小和 sha256 都和 file 一样。不在时为 false；没有权限等其他错误照常抛出。 */
async function isIntact(path: string, file: ModelFile): Promise<boolean> {
	let size: number;
	try {
		size = (await stat(path)).size;
	} catch (error) {
		if (errorCode(error) === "ENOENT") return false;
		throw error;
	}
	return size === file.size && (await sha256Of(path)) === file.sha256;
}

/** 文件内容的 sha256（十六进制小写）。 */
async function sha256Of(path: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest("hex");
}

/**
 * 下载一个模型文件到 target：先写到旁边的临时文件（<文件名>.<UUID>.tmp，只有自己能读写），边收边算 sha256，
 * 收完落盘；大小和 sha256 都对了再改名放到位，所以 target 上要么没有文件、要么是完整的。超过 idleTimeoutMs
 * 没收到数据、或者 options.signal 触发时中止。失败时删掉临时文件，抛出的错误写明文件名和原因。
 */
async function download(file: ModelFile, target: string, options: DownloadOptions): Promise<void> {
	const url = `${options.baseUrl ?? HUGGING_FACE}/${file.repo}/resolve/${file.revision}/${file.path}`;
	const idleMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
	const temp = `${target}.${randomUUID()}.tmp`;
	const controller = new AbortController();
	let timer = setTimeout(() => controller.abort(), idleMs);
	/** 收到数据了：重新开始计时。 */
	const stillAlive = () => {
		clearTimeout(timer);
		timer = setTimeout(() => controller.abort(), idleMs);
	};
	const signal =
		options.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, options.signal]);
	try {
		checkAborted(options.signal);
		const response = await fetch(url, { signal });
		if (!response.ok || response.body === null) throw new Error(`HTTP ${response.status}`);
		const hash = createHash("sha256");
		let size = 0;
		const handle = await open(temp, "wx", 0o600);
		try {
			for await (const chunk of response.body) {
				stillAlive();
				size += chunk.byteLength;
				if (size > file.size) throw new Error(`比应有的 ${file.size} 字节大`);
				hash.update(chunk);
				await handle.write(chunk);
			}
			// 收完了，后面的落盘和校验不算"没收到数据"
			clearTimeout(timer);
			await handle.sync();
		} finally {
			await handle.close();
		}
		if (size !== file.size) throw new Error(`收到 ${size} 字节，应有 ${file.size} 字节`);
		if (hash.digest("hex") !== file.sha256) throw new Error("sha256 不对");
		await rename(temp, target);
	} catch (error) {
		await rm(temp, { force: true });
		const reason = options.signal?.aborted
			? "已中止"
			: controller.signal.aborted
				? `超过 ${idleMs / 1000} 秒没收到数据`
				: fetchReason(error);
		throw new Error(`下载 ${file.name} 失败：${reason}`);
	} finally {
		clearTimeout(timer);
	}
}

/** fetch 出错的原因：连不上时它只说"fetch failed"，真正的错误代号（比如 ECONNREFUSED）在 cause 里。 */
function fetchReason(error: unknown): string {
	const cause = (error as { cause?: unknown } | undefined)?.cause;
	return errorCode(cause ?? error);
}

/** 向量的维数。 */
export const DIMENSIONS = 384;

/** 算向量的文字是哪一种：用户消息和搜索词是 query，笔记是 passage。模型训练时这样约定，前面要加对应的前缀。 */
export type EmbedKind = "query" | "passage";

/**
 * 一句最多交给模型这么多个编号（含前缀、开头和结尾），超过的截掉，只看前面的部分。笔记用模型的上限 512；
 * 查询只取 128（中文约 200 字）：耗时随长度涨，512 个在服务器上约 0.7 秒，这期间后端的主线程被占住，
 * 128 个约 0.12 秒（DECISIONS 2026-12-11"向量的查询只取前 128 个词块"）。
 */
export const MAX_TOKENS: Readonly<Record<EmbedKind, number>> = { query: 128, passage: 512 };

/**
 * 模型的名字，存在索引里：笔记的向量是用哪个模型、哪种截法算的。换了模型文件的版本或笔记的截法，名字跟着变，
 * 存着的向量清空重算。
 */
export const VECTOR_MODEL = `multilingual-e5-small-int8@${MODEL_FILE.revision.slice(0, 12)}+${TOKENIZER_FILE.revision.slice(0, 12)}/passage-${MAX_TOKENS.passage}`;

/** Memory 用到的向量器：模型的名字、算向量、关闭。真实的是 Embedder；测试用假的。 */
export type Vectorizer = {
	readonly model: string;
	embed(text: string, kind: EmbedKind): Promise<Float32Array>;
	close(): Promise<void>;
};

/** 分词：文字进去，出来 sentencepiece 的编号。真实的是 sentencepiece 的 encodeIds()；测试时换成假的。 */
export type Tokenizer = (text: string) => number[];

/** 推理：一串模型的编号进去，出来每个位置的隐藏状态（按位置排，每个位置 DIMENSIONS 个数）。release() 释放资源。 */
export type Encoder = {
	run(ids: readonly number[]): Promise<Float32Array>;
	release(): Promise<void>;
};

/**
 * sentencepiece 的编号换成模型的编号，照 XLM-R 的规则（和 Hugging Face 的 XLMRobertaTokenizer 一样）：
 * 编号加 1，未知词（0）换成 3；前面加开头 0，后面加结尾 2；总数超过 maxTokens 时截掉后面的。
 */
export function modelIds(pieceIds: readonly number[], maxTokens: number): number[] {
	return [0, ...pieceIds.slice(0, maxTokens - 2).map((id) => (id === 0 ? 3 : id + 1)), 2];
}

/**
 * 每个位置的隐藏状态加起来再归一化成长度 1（和先求平均再归一化一样）。hidden 的大小不是 tokens × DIMENSIONS 时抛错。
 * 加法用 32 位浮点、长度用 Math.hypot()，和选型实验的算法一致，算出的向量逐位相同。
 */
export function poolAndNormalize(hidden: Float32Array, tokens: number): Float32Array {
	if (hidden.length !== tokens * DIMENSIONS)
		throw new Error(`模型输出 ${hidden.length} 个数，应有 ${tokens * DIMENSIONS} 个`);
	const sum = new Float32Array(DIMENSIONS);
	for (let token = 0; token < tokens; token++) {
		for (let dim = 0; dim < DIMENSIONS; dim++) sum[dim] += hidden[token * DIMENSIONS + dim];
	}
	const norm = Math.hypot(...sum);
	return sum.map((value) => value / norm);
}

/**
 * 算向量的。一次算一句：请求排一个队，前一句算完再算下一句；某一句出错只影响它自己。
 * close() 以后不再接新的请求，等排着的算完再释放推理的资源。
 */
export class Embedder implements Vectorizer {
	readonly model = VECTOR_MODEL;
	readonly #tokenize: Tokenizer;
	readonly #encoder: Encoder;
	/** 请求排的队：一句算完（出错也算）再算下一句。 */
	readonly #queue = new SerialQueue();
	#closing: Promise<void> | undefined;

	/** 用给定的分词和推理建一个。真实的用 Embedder.load()；测试时直接传假的进来。 */
	constructor(tokenize: Tokenizer, encoder: Encoder) {
		this.#tokenize = tokenize;
		this.#encoder = encoder;
	}

	/**
	 * 从 dir 加载分词器和模型（文件要先经 ensureModelFiles() 准备好）。推理限 1 个线程、图优化全开，
	 * 和服务器上实测内存、速度时的设置一样。输入是 input_ids、attention_mask（全是 1）、token_type_ids（全是 0），
	 * 输出取 last_hidden_state。
	 */
	static async load(dir: string): Promise<Embedder> {
		const { SentencePieceProcessor } = await import("@sctg/sentencepiece-js");
		const ort = await import("onnxruntime-node");
		const processor = new SentencePieceProcessor();
		await processor.load(join(dir, TOKENIZER_FILE.name));
		const session = await ort.InferenceSession.create(join(dir, MODEL_FILE.name), {
			graphOptimizationLevel: "all",
			intraOpNumThreads: 1,
			interOpNumThreads: 1,
		});
		const encoder: Encoder = {
			async run(ids) {
				const shape = [1, ids.length];
				const output = await session.run({
					input_ids: new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), shape),
					attention_mask: new ort.Tensor("int64", new BigInt64Array(ids.length).fill(1n), shape),
					token_type_ids: new ort.Tensor("int64", new BigInt64Array(ids.length), shape),
				});
				const hidden = output.last_hidden_state?.data;
				if (!(hidden instanceof Float32Array)) throw new Error("模型没有输出 last_hidden_state");
				return hidden;
			},
			release: () => session.release(),
		};
		return new Embedder((text) => processor.encodeIds(text), encoder);
	}

	/** 算一段文字的向量（DIMENSIONS 个数，长度为 1）：前面加上 kind 对应的前缀，排队，轮到了再算。 */
	embed(text: string, kind: EmbedKind): Promise<Float32Array> {
		if (this.#closing !== undefined) return Promise.reject(new Error("向量模型已经关了"));
		return this.#queue.run(() => this.#compute(text, kind));
	}

	/** 算一句：加前缀、分词、换成模型的编号（按 kind 截断）、推理、求平均再归一化。 */
	async #compute(text: string, kind: EmbedKind): Promise<Float32Array> {
		const ids = modelIds(this.#tokenize(`${kind}: ${text}`), MAX_TOKENS[kind]);
		return poolAndNormalize(await this.#encoder.run(ids), ids.length);
	}

	/** 不再接新的请求，等排着的都算完，再释放推理的资源。可以重复调用，都等同一次关闭。 */
	close(): Promise<void> {
		this.#closing ??= this.#queue.idle().then(() => this.#encoder.release());
		return this.#closing;
	}
}

/**
 * tga serve 用的向量器：准备数据目录里的模型文件（第一次启动时下载，下载了就记一行日志，写明用了多久），再加载。
 * signal 触发时中止下载（后端关闭）。出错时抛出，由调用方记日志、退回关键词。
 */
export async function prepareEmbedder(
	dataDir: string,
	log: (line: string) => void,
	signal?: AbortSignal,
): Promise<Embedder> {
	const dir = modelDir(dataDir);
	const started = performance.now();
	const downloaded = await ensureModelFiles(dir, MODEL_FILES, log, { signal });
	if (downloaded.length > 0) {
		const seconds = ((performance.now() - started) / 1000).toFixed(0);
		log(`下载好了向量模型的文件 ${downloaded.join("、")}，用了 ${seconds} 秒`);
	}
	return Embedder.load(dir);
}
