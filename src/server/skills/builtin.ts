// 内置的 skill（DECISIONS 2026-12-12"skill（B-9）"，规格 3.18）：仓库里 builtin/ 下的两本手册，讲怎么装网上的 skill、
// 怎么把做过的事写成 skill。后端每次启动时按仓库里的版本写进 skill 文件夹，覆盖原来的，所以在 skill 文件夹里改它们留不住。
import { cp, lstat, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { errorCode } from "../text-file.ts";
import { skillsDir } from "./catalog.ts";

/** 内置的 skill，也是它们在仓库里和 skill 文件夹里的文件夹名。片段 skills 开头的说明里提到这两个名字。 */
export const BUILTIN_SKILLS = ["tga-skill-installer", "tga-skill-creator"] as const;

/** 仓库里放内置 skill 的文件夹。 */
export const BUILTIN_DIR = fileURLToPath(new URL("./builtin/", import.meta.url));

/**
 * 把内置的 skill 写进 <数据目录>/workspace/skills/，后端每次启动时在打开 pi-durable 之前调用，第一次请求就有它们。
 * 每个先删掉原来的：是链接或文件只删它自己，是文件夹就整个删掉，里面的链接只删链接、不跟着去删指向的东西
 * （Node 的 rm 用 lstat 判断，不跟随链接）；再从仓库复制一份，没有 skill 文件夹时一并建好。skill 文件夹本身是链接时
 * 不写（和读目录一样不跟着链接走，不然删、写的就是链接指向的别处）。出错时记一行日志、接着写下一个，不抛错：
 * 写不进内置的 skill 不该让后端启动不了。别的 skill 文件夹一律不碰。
 */
export async function writeBuiltinSkills(dataDir: string, log: (line: string) => void): Promise<void> {
	const root = skillsDir(dataDir);
	for (const name of BUILTIN_SKILLS) {
		const target = join(root, name);
		try {
			if (await isLink(root)) throw new Error("skill 文件夹是链接，不支持");
			await rm(target, { recursive: true, force: true });
			await cp(join(BUILTIN_DIR, name), target, { recursive: true });
		} catch (error) {
			log(`写不进内置的 skill ${name}：${errorCode(error)}`);
		}
	}
}

/** path 本身是不是链接；不存在时不是。 */
async function isLink(path: string): Promise<boolean> {
	try {
		return (await lstat(path)).isSymbolicLink();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}
