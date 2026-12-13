import { describe, expect, it } from "vitest";
import { commandAutocomplete, parseCommand } from "../src/cli/commands.ts";

describe("解析斜杠命令", () => {
	it("/ 前面没有文字、第一个词是 /new、/list、/switch、/model、/usage、/tasks、/mcp 之一时才是命令", () => {
		expect(parseCommand("/new")).toEqual({ kind: "new" });
		expect(parseCommand("/list")).toEqual({ kind: "list" });
		expect(parseCommand("/model")).toEqual({ kind: "model" });
		expect(parseCommand("/usage")).toEqual({ kind: "usage" });
		expect(parseCommand(" \n/usage  ")).toEqual({ kind: "usage" });
		expect(parseCommand("/tasks")).toEqual({ kind: "tasks" });
		expect(parseCommand("  /mcp ")).toEqual({ kind: "mcp" });
		// / 前面只有空格或空行也算。
		expect(parseCommand("  /new")).toEqual({ kind: "new" });
		expect(parseCommand("\n\n/list")).toEqual({ kind: "list" });
	});

	it("其他一律当普通消息：前面有文字、以 / 开头的消息、不认识或写错的命令名", () => {
		for (const text of [
			"看看 /new",
			"/etc 是什么",
			"/lis",
			"/New",
			"/newx",
			"/models",
			"/Model",
			"/usages",
			"/mcps",
			"/Usage",
			"/task",
			"/Tasks",
			"/",
			"/ new",
			"你好",
		]) {
			expect(parseCommand(text), text).toEqual({ kind: "message" });
		}
	});

	it("/switch 不带编号时同 /list；编号写成 41 或 #41 都可以", () => {
		expect(parseCommand("/switch")).toEqual({ kind: "switch" });
		expect(parseCommand("/switch 41")).toEqual({ kind: "switch", conversationId: 41 });
		expect(parseCommand("/switch   #41")).toEqual({ kind: "switch", conversationId: 41 });
		expect(parseCommand("/switch\n7")).toEqual({ kind: "switch", conversationId: 7 });
	});

	it("/model 厂商/模型：在第一个 / 处分开，模型 ID 里可以有 /", () => {
		const model = (provider: string, modelId: string) => ({ kind: "model", model: { provider, modelId } });
		expect(parseCommand("/model deepseek/deepseek-flash")).toEqual(model("deepseek", "deepseek-flash"));
		expect(parseCommand("/model openrouter/anthropic/claude-x")).toEqual(model("openrouter", "anthropic/claude-x"));
		// 自定义厂商的名字是主机名，可能带端口。
		expect(parseCommand("/model   proxy.example.com:8080/m1")).toEqual(model("proxy.example.com:8080", "m1"));
		expect(parseCommand("/model\nlocal/m1")).toEqual(model("local", "m1"));
	});

	it("/model add 打开添加框；后面多写了字时给出用法；名叫 add 的厂商照常切换", () => {
		expect(parseCommand("/model add")).toEqual({ kind: "addProvider" });
		expect(parseCommand("  /model   add  ")).toEqual({ kind: "addProvider" });
		const badArgs = { kind: "badArgs", hint: "用法：/model [厂商/模型]，或 /model add、/model dream [off]" };
		expect(parseCommand("/model add 多余的字")).toEqual(badArgs);
		expect(parseCommand("/model ADD")).toEqual(badArgs);
		expect(parseCommand("/model add/m1")).toEqual({ kind: "model", model: { provider: "add", modelId: "m1" } });
	});

	it("/model dream 可带 off，名叫 dream 的厂商仍可选作聊天模型", () => {
		expect(parseCommand("  /model   dream  ")).toEqual({ kind: "dreamModel" });
		expect(parseCommand("/model dream   off")).toEqual({ kind: "dreamModel", off: true });
		expect(parseCommand("/model dream off now")).toMatchObject({ kind: "badArgs" });
		expect(parseCommand("/model dream p/m")).toEqual({
			kind: "badArgs",
			hint: "用法：/model [厂商/模型]，或 /model add、/model dream [off]",
		});
		expect(parseCommand("/model dream/m")).toEqual({ kind: "model", model: { provider: "dream", modelId: "m" } });
	});

	it("命令名对、参数不对：给出用法", () => {
		const badArgs = (kind: string) => ({ kind: "badArgs", hint: expect.stringContaining(`用法：/${kind}`) });
		expect(parseCommand("/new 帮我写一首诗")).toEqual(badArgs("new"));
		expect(parseCommand("/new\n第二行")).toEqual(badArgs("new"));
		expect(parseCommand("/list 2")).toEqual(badArgs("list"));
		expect(parseCommand("/usage 今天")).toEqual(badArgs("usage"));
		expect(parseCommand("/tasks 全部")).toEqual(badArgs("tasks"));
		expect(parseCommand("/mcp weather")).toEqual(badArgs("mcp"));
		for (const args of ["abc", "0", "-1", "4.5", "# 41", "41 42", "99999999999999999999"]) {
			expect(parseCommand(`/switch ${args}`), args).toEqual(badArgs("switch"));
		}
		// 只写了厂商、缺厂商或模型、中间有空格。
		for (const args of ["deepseek", "deepseek/", "/deepseek-flash", "deepseek/a b", "deep seek/a", "a/b c/d"]) {
			expect(parseCommand(`/model ${args}`), args).toEqual(badArgs("model"));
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
		expect(await names("/")).toEqual(["new", "list", "switch", "model", "usage", "tasks", "mcp"]);
		expect(await names("/ta")).toEqual(["tasks"]);
		expect(await names("  /sw")).toEqual(["switch"]);
		expect(await names("/m")).toEqual(["model", "mcp"]);
		expect(await names("/mc")).toEqual(["mcp"]);
		expect(await names("/us")).toEqual(["usage"]);
		expect(await names("看看 /")).toBeNull();
		expect(await names("你好")).toBeNull();
	});

	it("不补全参数和文件路径", async () => {
		expect(await names("/switch 4")).toBeNull();
		expect(await names("/model deep")).toBeNull();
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
