import { describe, expect, it } from "vitest";
import { commandAutocomplete, parseCommand } from "../src/cli/commands.ts";

describe("解析斜杠命令", () => {
	it("/ 前面没有文字、第一个词是 /new、/list、/switch 之一时才是命令", () => {
		expect(parseCommand("/new")).toEqual({ kind: "new" });
		expect(parseCommand("/list")).toEqual({ kind: "list" });
		// / 前面只有空格或空行也算。
		expect(parseCommand("  /new")).toEqual({ kind: "new" });
		expect(parseCommand("\n\n/list")).toEqual({ kind: "list" });
	});

	it("其他一律当普通消息：前面有文字、以 / 开头的消息、不认识或写错的命令名", () => {
		for (const text of ["看看 /new", "/etc 是什么", "/lis", "/New", "/newx", "/", "/ new", "你好"]) {
			expect(parseCommand(text), text).toEqual({ kind: "message" });
		}
	});

	it("/switch 不带编号时同 /list；编号写成 41 或 #41 都可以", () => {
		expect(parseCommand("/switch")).toEqual({ kind: "switch" });
		expect(parseCommand("/switch 41")).toEqual({ kind: "switch", conversationId: 41 });
		expect(parseCommand("/switch   #41")).toEqual({ kind: "switch", conversationId: 41 });
		expect(parseCommand("/switch\n7")).toEqual({ kind: "switch", conversationId: 7 });
	});

	it("命令名对、参数不对：给出用法", () => {
		const usage = (kind: string) => ({ kind: "usage", usage: expect.stringContaining(`用法：/${kind}`) });
		expect(parseCommand("/new 帮我写一首诗")).toEqual(usage("new"));
		expect(parseCommand("/new\n第二行")).toEqual(usage("new"));
		expect(parseCommand("/list 2")).toEqual(usage("list"));
		for (const args of ["abc", "0", "-1", "4.5", "# 41", "41 42", "99999999999999999999"]) {
			expect(parseCommand(`/switch ${args}`), args).toEqual(usage("switch"));
		}
	});
});

describe("命令菜单的补全来源", () => {
	const signal = new AbortController().signal;
	const provider = commandAutocomplete();
	/** 光标在 line 末尾时的补全项名字；没有补全时为 null。 */
	async function names(line: string, force = false): Promise<string[] | null> {
		const suggestions = await provider.getSuggestions([line], 0, line.length, { signal, force });
		return suggestions === null ? null : suggestions.items.map((item) => item.value);
	}

	it("只在 / 前面没有文字时给出命令，接着打字按命令名筛选", async () => {
		expect(await names("/")).toEqual(["new", "list", "switch"]);
		expect(await names("  /sw")).toEqual(["switch"]);
		expect(await names("看看 /")).toBeNull();
		expect(await names("你好")).toBeNull();
	});

	it("不补全参数和文件路径", async () => {
		expect(await names("/switch 4")).toBeNull();
		expect(await names("/new @src")).toBeNull();
		// 光标不在命令名上时按 Tab，输入框会强制请求文件路径补全，这里一律不给。
		expect(await names("/", true)).toBeNull();
		expect(await names("/switch ./", true)).toBeNull();
	});

	it("补全时换上完整的命令名，后面加一个空格", () => {
		const result = provider.applyCompletion(["/sw"], 0, 3, { value: "switch", label: "switch" }, "/sw");
		expect(result).toEqual({ lines: ["/switch "], cursorLine: 0, cursorCol: 8 });
	});
});
