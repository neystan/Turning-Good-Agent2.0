import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

/** 仓库根目录。 */
const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** U+FEFF 的 UTF-8 编码。 */
const BOM_BYTES = Buffer.from([0xef, 0xbb, 0xbf]);

/** 仓库根目录下 dir 里所有的 .ts 文件（包括子目录），路径相对仓库根目录。 */
async function tsFiles(dir: string): Promise<string[]> {
	const entries = await readdir(join(ROOT, dir), { recursive: true, withFileTypes: true });
	return entries
		.filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
		.map((entry) => relative(ROOT, join(entry.parentPath, entry.name)));
}

it("src/ 和 test/ 的 .ts 文件里没有 U+FEFF 字符本身：它在编辑器和 diff 里看不见，要写成转义", async () => {
	const files = [...(await tsFiles("src")), ...(await tsFiles("test"))];
	expect(files).toContain(join("src", "server", "tga-md.ts"));
	const found: string[] = [];
	for (const file of files) {
		if ((await readFile(join(ROOT, file))).includes(BOM_BYTES)) found.push(file);
	}
	expect(found).toEqual([]);
});
