import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
	DIMENSIONS,
	Embedder,
	type Encoder,
	ensureModelFiles,
	MAX_TOKENS,
	MODEL_FILE,
	type ModelFile,
	modelDir,
	modelIds,
	poolAndNormalize,
	prepareEmbedder,
	TOKENIZER_FILE,
	VECTOR_MODEL,
} from "../src/server/memory/embedder.ts";

/** 新建一个临时目录，测试结束时删掉。 */
async function tempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "tga-embedder-"));
	onTestFinished(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
	return dir;
}

/** 一个假的模型文件：内容是 text，大小和 sha256 按内容算。 */
function fakeFile(name: string, text: string): { file: ModelFile; body: Buffer } {
	const body = Buffer.from(text);
	const sha256 = createHash("sha256").update(body).digest("hex");
	return {
		file: { name, repo: "test/e5", revision: "abc123", path: `onnx/${name}`, size: body.length, sha256 },
		body,
	};
}

/** 假文件在服务上的路径：和 Hugging Face 一样是 /<仓库>/resolve/<提交>/<路径>。 */
function urlPath(file: ModelFile): string {
	return `/${file.repo}/resolve/${file.revision}/${file.path}`;
}

/** 起一个本地 HTTP 服务，收到请求交给 handler；记下请求的路径。测试结束时断开所有连接再关掉。 */
async function startServer(
	handler: (path: string, response: ServerResponse) => void,
): Promise<{ baseUrl: string; requests: string[] }> {
	const requests: string[] = [];
	const server = createServer((request, response) => {
		requests.push(request.url ?? "");
		handler(request.url ?? "", response);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	onTestFinished(
		() =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	);
	const { port } = server.address() as AddressInfo;
	return { baseUrl: `http://127.0.0.1:${port}`, requests };
}

/** 按路径给文件的 handler：bodies 里有的照给，没有的回 404。 */
function serving(bodies: Map<string, Buffer>): (path: string, response: ServerResponse) => void {
	return (path, response) => {
		const body = bodies.get(path);
		if (body === undefined) {
			response.writeHead(404).end();
			return;
		}
		response.writeHead(200, { "Content-Length": body.length }).end(body);
	};
}

/** 一个还没建的模型目录（在临时目录下两层，测试会不会顺带把上一层也建好）。 */
async function newModelDir(): Promise<string> {
	return join(await tempDir(), "models", "multilingual-e5-small");
}

describe("模型文件", () => {
	const a = fakeFile("model.onnx", "假的模型");
	const b = fakeFile("tokenizer.model", "假的分词表");

	it("不在的文件从固定的版本下载，校验通过才放到位，不留临时文件", async () => {
		const { baseUrl, requests } = await startServer(
			serving(
				new Map([
					[urlPath(a.file), a.body],
					[urlPath(b.file), b.body],
				]),
			),
		);
		const dir = await newModelDir();
		const logs: string[] = [];
		const downloaded = await ensureModelFiles(dir, [a.file, b.file], (line) => logs.push(line), { baseUrl });
		expect(downloaded).toEqual(["model.onnx", "tokenizer.model"]);
		expect(requests).toEqual([
			"/test/e5/resolve/abc123/onnx/model.onnx",
			"/test/e5/resolve/abc123/onnx/tokenizer.model",
		]);
		expect(await readFile(join(dir, "model.onnx"), "utf8")).toBe("假的模型");
		expect(await readFile(join(dir, "tokenizer.model"), "utf8")).toBe("假的分词表");
		expect((await readdir(dir)).sort()).toEqual(["model.onnx", "tokenizer.model"]);
		expect(logs).toEqual([]);
	});

	it("已经有了而且对，不再下载", async () => {
		const { baseUrl, requests } = await startServer(serving(new Map()));
		const dir = await newModelDir();
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "model.onnx"), a.body);
		await writeFile(join(dir, "tokenizer.model"), b.body);
		expect(await ensureModelFiles(dir, [a.file, b.file], () => {}, { baseUrl })).toEqual([]);
		expect(requests).toEqual([]);
	});

	it("在但内容不对（大小一样、sha256 不同，或大小不同）：重新下载，换成对的", async () => {
		const { baseUrl } = await startServer(
			serving(
				new Map([
					[urlPath(a.file), a.body],
					[urlPath(b.file), b.body],
				]),
			),
		);
		const dir = await newModelDir();
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "model.onnx"), Buffer.alloc(a.body.length, 1));
		await writeFile(join(dir, "tokenizer.model"), "短");
		expect(await ensureModelFiles(dir, [a.file, b.file], () => {}, { baseUrl })).toEqual([
			"model.onnx",
			"tokenizer.model",
		]);
		expect(await readFile(join(dir, "model.onnx"), "utf8")).toBe("假的模型");
		expect(await readFile(join(dir, "tokenizer.model"), "utf8")).toBe("假的分词表");
	});

	it("下载到的 sha256 不对：抛错，写明文件和原因，不留下文件和临时文件", async () => {
		const wrong = Buffer.alloc(a.body.length, 7);
		const { baseUrl } = await startServer(serving(new Map([[urlPath(a.file), wrong]])));
		const dir = await newModelDir();
		await expect(ensureModelFiles(dir, [a.file], () => {}, { baseUrl })).rejects.toThrow(
			"下载 model.onnx 失败：sha256 不对",
		);
		expect(await readdir(dir)).toEqual([]);
	});

	it("下载到的大小不对：短了、长了都抛错，不留下文件", async () => {
		const short = await startServer(serving(new Map([[urlPath(a.file), a.body.subarray(0, 3)]])));
		const dir = await newModelDir();
		await expect(ensureModelFiles(dir, [a.file], () => {}, { baseUrl: short.baseUrl })).rejects.toThrow(
			`下载 model.onnx 失败：收到 3 字节，应有 ${a.body.length} 字节`,
		);
		const long = await startServer(
			serving(new Map([[urlPath(a.file), Buffer.concat([a.body, Buffer.from("多出来的")])]])),
		);
		await expect(ensureModelFiles(dir, [a.file], () => {}, { baseUrl: long.baseUrl })).rejects.toThrow(
			`下载 model.onnx 失败：比应有的 ${a.body.length} 字节大`,
		);
		expect(await readdir(dir)).toEqual([]);
	});

	it("HTTP 出错：抛错，写明状态码", async () => {
		const { baseUrl } = await startServer(serving(new Map()));
		const dir = await newModelDir();
		await expect(ensureModelFiles(dir, [a.file], () => {}, { baseUrl })).rejects.toThrow(
			"下载 model.onnx 失败：HTTP 404",
		);
	});

	it("连不上：抛错，写明错误代号", async () => {
		const server = createServer();
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as AddressInfo;
		await new Promise<void>((resolve) => server.close(() => resolve()));
		const dir = await newModelDir();
		await expect(ensureModelFiles(dir, [a.file], () => {}, { baseUrl: `http://127.0.0.1:${port}` })).rejects.toThrow(
			"下载 model.onnx 失败：ECONNREFUSED",
		);
	});

	it("下载中途停住：超过时限没收到数据就放弃，不留临时文件", async () => {
		const { baseUrl } = await startServer((_path, response) => {
			// 先给一部分，之后再也不给
			response.writeHead(200, { "Content-Length": a.body.length });
			response.write(a.body.subarray(0, 2));
		});
		const dir = await newModelDir();
		await expect(ensureModelFiles(dir, [a.file], () => {}, { baseUrl, idleTimeoutMs: 200 })).rejects.toThrow(
			"下载 model.onnx 失败：超过 0.2 秒没收到数据",
		);
		expect(await readdir(dir)).toEqual([]);
	});

	it("下载慢但一直有数据进来：总时长超过时限也下得完（时限按多久没收到数据算）", async () => {
		const { baseUrl } = await startServer((_path, response) => {
			// 每 60 毫秒给一个字节，总共约 0.7 秒，比时限（0.2 秒）长得多
			response.writeHead(200, { "Content-Length": a.body.length });
			let sent = 0;
			const timer = setInterval(() => {
				response.write(a.body.subarray(sent, sent + 1));
				sent++;
				if (sent >= a.body.length) {
					clearInterval(timer);
					response.end();
				}
			}, 60);
			response.on("close", () => clearInterval(timer));
		});
		const dir = await newModelDir();
		expect(await ensureModelFiles(dir, [a.file], () => {}, { baseUrl, idleTimeoutMs: 200 })).toEqual(["model.onnx"]);
		expect(await readFile(join(dir, "model.onnx"), "utf8")).toBe("假的模型");
	});

	it("后端关闭（signal 触发）时中止下载，不留临时文件", async () => {
		const { baseUrl } = await startServer((_path, response) => {
			response.writeHead(200, { "Content-Length": a.body.length });
			response.write(a.body.subarray(0, 2));
		});
		const dir = await newModelDir();
		const controller = new AbortController();
		const pending = ensureModelFiles(dir, [a.file], () => {}, { baseUrl, signal: controller.signal });
		setTimeout(() => controller.abort(), 50);
		await expect(pending).rejects.toThrow("下载 model.onnx 失败：已中止");
		expect(await readdir(dir)).toEqual([]);
		// 已经中止了：不再去下
		await expect(ensureModelFiles(dir, [a.file], () => {}, { baseUrl, signal: controller.signal })).rejects.toThrow(
			"下载 model.onnx 失败：已中止",
		);
	});

	it("prepareEmbedder 把 signal 交给下载：已经中止时不下载，报已中止", async () => {
		const dataDir = await tempDir();
		await expect(prepareEmbedder(dataDir, () => {}, AbortSignal.abort())).rejects.toThrow(
			"下载 model_quantized.onnx 失败：已中止",
		);
		expect(await readdir(modelDir(dataDir))).toEqual([]);
	});

	it("先删掉上次没下完留下的临时文件", async () => {
		const { baseUrl } = await startServer(serving(new Map([[urlPath(a.file), a.body]])));
		const dir = await newModelDir();
		await mkdir(dir, { recursive: true });
		const leftover = `model.onnx.${randomUUID()}.tmp`;
		await writeFile(join(dir, leftover), "下了一半");
		await ensureModelFiles(dir, [a.file], () => {}, { baseUrl });
		expect(await readdir(dir)).toEqual(["model.onnx"]);
	});
});

describe("编号和向量", () => {
	it("模型的名字含两个文件的版本和笔记的截法：换了哪一样，存着的向量都会清空重算", () => {
		expect(VECTOR_MODEL).toContain(MODEL_FILE.revision.slice(0, 12));
		expect(VECTOR_MODEL).toContain(TOKENIZER_FILE.revision.slice(0, 12));
		expect(VECTOR_MODEL).toContain(`passage-${MAX_TOKENS.passage}`);
	});

	it("sentencepiece 的编号换成模型的：加 1，未知词换成 3，前后加 0 和 2", () => {
		expect(modelIds([5, 0, 9], 512)).toEqual([0, 6, 3, 10, 2]);
		expect(modelIds([], 512)).toEqual([0, 2]);
	});

	it("超过上限的截掉后面的，上限含开头和结尾", () => {
		const ids = modelIds(
			Array.from({ length: 600 }, (_, index) => index + 10),
			512,
		);
		expect(ids).toHaveLength(512);
		expect(ids[0]).toBe(0);
		expect(ids[1]).toBe(11);
		expect(ids[510]).toBe(520);
		expect(ids[511]).toBe(2);
		expect(modelIds([5, 6, 7, 8], 4)).toEqual([0, 6, 7, 2]);
	});

	it("每个位置的隐藏状态求平均，再归一化成长度 1", () => {
		const hidden = new Float32Array(2 * DIMENSIONS);
		hidden[0] = 3;
		hidden[DIMENSIONS + 1] = 4;
		const vector = poolAndNormalize(hidden, 2);
		expect(vector).toHaveLength(DIMENSIONS);
		expect(vector[0]).toBeCloseTo(0.6, 6);
		expect(vector[1]).toBeCloseTo(0.8, 6);
		expect(vector.slice(2).every((value) => value === 0)).toBe(true);
	});

	it("模型输出的大小不对时抛错", () => {
		expect(() => poolAndNormalize(new Float32Array(DIMENSIONS), 2)).toThrow(
			`模型输出 ${DIMENSIONS} 个数，应有 ${2 * DIMENSIONS} 个`,
		);
	});
});

/** 假的推理：每个位置的隐藏状态只在第 0 维是 1，算出的向量总是 [1, 0, 0, ...]。记下收到的编号和释放的次数。 */
function fakeEncoder(
	run?: (ids: readonly number[]) => Promise<Float32Array>,
): Encoder & { inputs: number[][]; released: number } {
	const encoder = {
		inputs: [] as number[][],
		released: 0,
		async run(ids: readonly number[]): Promise<Float32Array> {
			encoder.inputs.push([...ids]);
			if (run !== undefined) return run(ids);
			const hidden = new Float32Array(ids.length * DIMENSIONS);
			for (let token = 0; token < ids.length; token++) hidden[token * DIMENSIONS] = 1;
			return hidden;
		},
		async release(): Promise<void> {
			encoder.released++;
		},
	};
	return encoder;
}

/** 等一会儿，让排着的微任务和 setImmediate 都走一遍。 */
function settle(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

describe("算向量", () => {
	it("文字前面加上前缀再分词，编号换成模型的，算出长度为 1 的向量", async () => {
		const texts: string[] = [];
		const encoder = fakeEncoder();
		const embedder = new Embedder((text) => {
			texts.push(text);
			return [7, 0];
		}, encoder);
		const vector = await embedder.embed("车险哪天到期？", "query");
		await embedder.embed("车险 2027-03-15 到期。", "passage");
		expect(texts).toEqual(["query: 车险哪天到期？", "passage: 车险 2027-03-15 到期。"]);
		expect(encoder.inputs[0]).toEqual([0, 8, 3, 2]);
		expect(vector[0]).toBe(1);
		expect(vector.slice(1).every((value) => value === 0)).toBe(true);
	});

	it("查询最多交给模型 128 个编号，笔记最多 512 个", async () => {
		expect(MAX_TOKENS).toEqual({ query: 128, passage: 512 });
		const encoder = fakeEncoder();
		const embedder = new Embedder(() => Array.from({ length: 600 }, (_, index) => index + 10), encoder);
		await embedder.embed("很长的一段话", "query");
		await embedder.embed("很长的一条笔记", "passage");
		expect(encoder.inputs.map((ids) => ids.length)).toEqual([128, 512]);
		expect(encoder.inputs[0]?.at(-2)).toBe(136);
		expect(encoder.inputs[0]?.at(-1)).toBe(2);
	});

	it("一次算一句：同时来的请求排队，前一句算完才开始下一句", async () => {
		const pending: (() => void)[] = [];
		let running = 0;
		let most = 0;
		const encoder = fakeEncoder(async (ids) => {
			running++;
			most = Math.max(most, running);
			await new Promise<void>((resolve) => pending.push(resolve));
			running--;
			return new Float32Array(ids.length * DIMENSIONS).fill(1);
		});
		const embedder = new Embedder(() => [5], encoder);
		const first = embedder.embed("第一句", "query");
		const second = embedder.embed("第二句", "query");
		await settle();
		expect(encoder.inputs).toHaveLength(1);
		pending.shift()?.();
		await first;
		await settle();
		expect(encoder.inputs).toHaveLength(2);
		pending.shift()?.();
		await second;
		expect(most).toBe(1);
	});

	it("某一句出错只影响它自己，后面的照常算", async () => {
		let calls = 0;
		const encoder = fakeEncoder(async (ids) => {
			calls++;
			if (calls === 1) throw new Error("推理出错");
			return new Float32Array(ids.length * DIMENSIONS).fill(1);
		});
		const embedder = new Embedder(() => [5], encoder);
		const first = embedder.embed("第一句", "query");
		const second = embedder.embed("第二句", "query");
		await expect(first).rejects.toThrow("推理出错");
		expect(await second).toHaveLength(DIMENSIONS);
	});

	it("关闭时等排着的算完再释放，只释放一次；关了以后不再接请求", async () => {
		const pending: (() => void)[] = [];
		const encoder = fakeEncoder(async (ids) => {
			await new Promise<void>((resolve) => pending.push(resolve));
			return new Float32Array(ids.length * DIMENSIONS).fill(1);
		});
		const embedder = new Embedder(() => [5], encoder);
		const running = embedder.embed("正在算的", "query");
		await settle();
		const closing = embedder.close();
		expect(embedder.close()).toBe(closing);
		await expect(embedder.embed("关了以后来的", "query")).rejects.toThrow("向量模型已经关了");
		await settle();
		expect(encoder.released).toBe(0);
		pending.shift()?.();
		expect(await running).toHaveLength(DIMENSIONS);
		await closing;
		expect(encoder.released).toBe(1);
		expect(encoder.inputs).toHaveLength(1);
	});
});
