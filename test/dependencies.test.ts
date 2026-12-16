// 依赖方向（docs/ARCHITECTURE.md 第 3 节）：扫 src/ 下每个文件引了谁，按下面两张表检查。
// 只引类型的也算：方向说的是"谁知道谁"，不只是运行时谁加载谁。
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/** src/ 的绝对路径。 */
const SRC = fileURLToPath(new URL("../src", import.meta.url));

/** 四块加入口之间谁能引谁。 */
const AREAS: Readonly<Record<string, readonly string[]>> = {
	protocol: [],
	shared: [],
	server: ["protocol", "shared"],
	cli: ["protocol", "shared"],
	main: ["server", "cli"],
};

/**
 * server/ 里的模块（子目录，或者直接放在 server/ 下的文件）从下到上的先后：只能引排在自己前面的。
 * 分成五组只是为了好读，组里也按先后。加新模块时把它放到它要引的那些模块后面。
 */
const SERVER_ORDER: readonly (readonly string[])[] = [
	// 基础：不知道有哪些功能。
	[
		"startup-error",
		"config-json",
		"text-file",
		"compaction-summary",
		"header-line",
		"storage",
		"data-dir",
		"models",
		"model-config",
	],
	// 功能：各管一件事，后面的可以用前面的。
	[
		"conversations",
		"execution-env",
		"relay",
		"tga-md",
		"skills",
		"mcp",
		"web",
		"schedule",
		"background",
		"subagent",
		"memory",
		"dreaming",
		"tasks",
	],
	// worker 的扩展：把功能装到一起。
	["extension"],
	// Router：建在 worker 之上。
	["router"],
	// 组装：打开 Harness、处理请求、网关、启动。
	["harness", "handlers", "gateway", "serve", "serve-command"],
];

/** src/ 下所有 .ts 和 .mjs 文件，路径相对 src/，用正斜杠。 */
async function sourceFiles(): Promise<string[]> {
	const entries = await readdir(SRC, { recursive: true, withFileTypes: true });
	return entries
		.filter((entry) => entry.isFile() && /\.(ts|mjs)$/u.test(entry.name))
		.map((entry) =>
			posix.relative(SRC.replaceAll("\\", "/"), join(entry.parentPath, entry.name).replaceAll("\\", "/")),
		)
		.sort();
}

/** import … from、export … from、只为副作用的 import、动态的 import() 里的路径。 */
const IMPORTS =
	/\b(?:import|export)\b[^;'"`]*?\bfrom\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|^\s*import\s+["']([^"']+)["']/gmu;

/** 每个文件引了 src/ 里的哪些文件（只看相对路径的引入，包不算）。 */
async function importGraph(): Promise<Map<string, string[]>> {
	const files = await sourceFiles();
	const known = new Set(files);
	const graph = new Map<string, string[]>();
	for (const file of files) {
		const text = await readFile(join(SRC, file), "utf8");
		const targets = new Set<string>();
		for (const match of text.matchAll(IMPORTS)) {
			const specifier = match[1] ?? match[2] ?? match[3] ?? "";
			if (!specifier.startsWith(".")) continue;
			const target = posix.join(dirname(file).replaceAll("\\", "/"), specifier);
			if (known.has(target)) targets.add(target);
		}
		graph.set(file, [...targets]);
	}
	return graph;
}

/** 文件属于哪一块：第一段目录名；src/ 下的 main.ts 是入口。 */
function areaOf(file: string): string {
	return file.includes("/") ? (file.split("/")[0] ?? "") : file.replace(/\.(ts|mjs)$/u, "");
}

/** server/ 里的文件属于哪个模块：子目录名，或者直接放在 server/ 下的文件名（不带扩展名）；别处的文件为 undefined。 */
function serverModuleOf(file: string): string | undefined {
	const parts = file.split("/");
	if (parts[0] !== "server") return undefined;
	return (parts[1] ?? "").replace(/\.(ts|mjs)$/u, "");
}

describe("依赖方向", () => {
	it("扫得到引用：静态的、只引类型的、动态的都算", async () => {
		const graph = await importGraph();
		expect(graph.get("main.ts")).toEqual(expect.arrayContaining(["server/serve-command.ts", "cli/cli.ts"]));
		expect(graph.get("server/memory/tools.ts")).toEqual(
			expect.arrayContaining(["server/storage.ts", "protocol/details.ts", "server/memory/memory.ts"]),
		);
		expect(graph.get("cli/ui/render.ts")).toContain("protocol/details.ts");
	});

	it("protocol、shared 谁也不引；server 和 cli 只引这两块，互不相引；入口引 server 和 cli", async () => {
		const wrong: string[] = [];
		for (const [file, targets] of await importGraph()) {
			const from = areaOf(file);
			const allowed = AREAS[from];
			if (allowed === undefined) {
				wrong.push(`${file}：src/ 下多了一块 ${from}，先在 AREAS 里写明它能引谁`);
				continue;
			}
			for (const target of targets) {
				const to = areaOf(target);
				if (to !== from && !allowed.includes(to)) wrong.push(`${file} 引了 ${target}：${from} 不能引 ${to}`);
			}
		}
		expect(wrong).toEqual([]);
	});

	it("server/ 里的模块只引排在自己前面的；每个模块都在表里，表里没有多余的", async () => {
		const order = SERVER_ORDER.flat();
		const graph = await importGraph();
		const present = new Set([...graph.keys()].flatMap((file) => serverModuleOf(file) ?? []));
		expect(
			[...present].filter((name) => !order.includes(name)).map((name) => `${name} 不在 SERVER_ORDER 里`),
		).toEqual([]);
		expect(order.filter((name) => !present.has(name)).map((name) => `SERVER_ORDER 里的 ${name} 已经没有了`)).toEqual(
			[],
		);
		expect(new Set(order).size).toBe(order.length);
		const wrong: string[] = [];
		for (const [file, targets] of graph) {
			const from = serverModuleOf(file);
			if (from === undefined) continue;
			for (const target of targets) {
				const to = serverModuleOf(target);
				if (to === undefined || to === from) continue;
				if (order.indexOf(to) > order.indexOf(from)) {
					wrong.push(`${file} 引了 ${target}：${from} 排在 ${to} 前面，不能引它`);
				}
			}
		}
		expect(wrong).toEqual([]);
	});

	it("文件之间没有循环引用（只引类型的也算）", async () => {
		const graph = await importGraph();
		const cycles: string[] = [];
		const state = new Map<string, "visiting" | "done">();
		const stack: string[] = [];
		const visit = (file: string): void => {
			state.set(file, "visiting");
			stack.push(file);
			for (const target of graph.get(file) ?? []) {
				if (state.get(target) === "visiting")
					cycles.push([...stack.slice(stack.indexOf(target)), target].join(" → "));
				else if (!state.has(target)) visit(target);
			}
			stack.pop();
			state.set(file, "done");
		};
		for (const file of graph.keys()) if (!state.has(file)) visit(file);
		expect(cycles).toEqual([]);
	});
});
