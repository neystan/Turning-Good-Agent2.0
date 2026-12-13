// tga cli 的界面：pi-tui 的主屏模式，保留终端原有的滚动记录。
// 从上到下依次是对话内容、正在生成的回答、正在运行的工具调用、排队和待发的消息、状态栏、输入框
// （/list 时换成对话列表，/model 时换成模型列表，/model add 时换成添加框，/usage、/tasks、/mcp 时换成只读面板）。
// 只通过 Connection 拿数据、发请求。
import type { EntryRecord, TranscriptItem, TranscriptView } from "@earendil-works/pi-durable";
import {
	type Component,
	Container,
	Editor,
	isKeyRelease,
	Key,
	matchesKey,
	type SelectItem,
	SelectList,
	setCapabilityOverrides,
	type Terminal,
	Text,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import type { AttachedNoteSummary, ModelRef } from "../../protocol/messages.ts";
import { commandAutocomplete, parseCommand } from "../commands.ts";
import type { Connection, ConnectionState, NewProvider } from "../connection.ts";
import { AddProviderBox } from "./add-provider.ts";
import { InfoPanel } from "./info-panel.ts";
import { mcpLines } from "./mcp-panel.ts";
import {
	AnswerView,
	type ArgsLookup,
	attachedNotesView,
	type CallArgs,
	conversationItem,
	currentModel,
	currentUsage,
	EDITOR_THEME,
	entryView,
	type Hint,
	LiveToolsView,
	liveAnswer,
	modelItem,
	modelName,
	problemsText,
	QueueView,
	sameModel,
	statusText,
} from "./render.ts";
import { tasksLines } from "./tasks-panel.ts";
import { USAGE_NOTE, usageLines } from "./usage-panel.ts";

/** 对话列表和模型列表最多显示几行，多了可以滚动。 */
const LIST_ROWS = 10;

/**
 * 对话列表里留给右边说明的列数。说明最长是"当前 · 回答中 · 2026-11-02"，26 列；
 * 再加上 pi-tui 选择列表的选中标记和留白，共 30 列。标题列按最长的标题定宽，最宽到终端宽度减去这些。
 */
const LIST_NOTE_COLUMNS = 30;

/**
 * 模型列表里留给右边说明的列数。说明只有"当前"，但 pi-tui 的选择列表要右边剩下超过 10 列才显示说明，所以留 11 列；
 * 再加上选中标记和留白，共 15 列。
 */
const MODEL_NOTE_COLUMNS = 15;

/** 列表里一个模型也没有时的提示。 */
const NO_MODELS_TEXT = "没有可选的模型：models.json 里的厂商都没有对话模型";

export type App = {
	/** 连接的状态变了：更新界面。 */
	update(state: ConnectionState): void;
	/** 用户按 Ctrl+C 时完成。 */
	readonly quit: Promise<void>;
	/** 停止界面，把终端恢复原样。 */
	stop(): Promise<void>;
};

/** 内容不为空时，前面空一行，让各块分开。 */
class Spaced implements Component {
	readonly #content: Component;

	constructor(content: Component) {
		this.#content = content;
	}

	render(width: number): string[] {
		const lines = this.#content.render(width);
		return lines.length === 0 ? lines : ["", ...lines];
	}

	invalidate(): void {
		this.#content.invalidate();
	}
}

/** 把几个组件上下叠成一个。 */
function stacked(...components: Component[]): Component {
	const container = new Container();
	for (const component of components) container.addChild(component);
	return container;
}

/** 记下回答条目里工具调用的参数，按调用编号放进 calls。其他条目什么都不做。 */
function rememberCalls(entry: EntryRecord, calls: Map<string, CallArgs>): void {
	const message = entry.model?.[0];
	if (entry.kind !== "pi.assistant" || message?.role !== "assistant") return;
	for (const block of message.content) {
		if (block.type === "toolCall") calls.set(block.id, block.arguments);
	}
}

/** 工具结果条目找不到参数（它的回答还没加载）时，返回它的调用编号；其他情况返回 undefined。 */
function missingCall(entry: EntryRecord, calls: Map<string, CallArgs>): string | undefined {
	const message = entry.model?.[0];
	if (entry.kind !== "pi.tool-result" || message?.role !== "toolResult") return undefined;
	return calls.has(message.toolCallId) ? undefined : message.toolCallId;
}

/** 在 terminal 上打开界面。connection 的状态变化由调用方转给 update()。 */
export function startApp(terminal: Terminal, connection: Connection): App {
	// 回答里的 Markdown 链接不用终端的超链接（OSC 8）：超链接只显示链接文字，文字和实际地址不一样时看不出来，
	// 而回答可能受网页内容诱导。关掉以后 pi-tui 显示成"文字 (地址)"。
	setCapabilityOverrides({ hyperlinks: false });
	const tui = new TuiMainScreen(terminal);
	const transcript = new Container();
	const live = new AnswerView();
	const liveTools = new LiveToolsView();
	const queue = new QueueView();
	const status = new Text("", 0, 0);
	const editor = new Editor(tui, EDITOR_THEME);
	editor.setAutocompleteProvider(commandAutocomplete());
	/** 最下面一块平时是输入框，执行命令时可以换成列表、添加框或只读面板。 */
	const bottom = new Container();
	bottom.addChild(editor);
	for (const component of [
		transcript,
		new Spaced(live),
		new Spaced(liveTools),
		new Spaced(queue),
		new Spaced(status),
		bottom,
	]) {
		tui.addChild(component);
	}

	/**
	 * 显示过的条目组件，按条目编号；换了对话就清空。条目提交后不再变化，组件一般可以一直复用。
	 * 例外是工具结果：建组件时它的回答还没加载（比如在缺口里），调用行只能写工具名，missing 记下缺参数的调用编号；
	 * 补齐缺口、找到参数以后，重建这一条。另一个例外是用户消息下面附上的笔记（notes）：变了就重建这一条。
	 */
	const shown = new Map<
		number,
		{ component: Component; missing: string | undefined; notes: readonly AttachedNoteSummary[] | undefined }
	>();
	let shownItems: readonly TranscriptItem[] | undefined;
	let shownNotes: ConnectionState["attachedNotes"] | undefined;
	let shownConversation: number | undefined;
	/**
	 * 回答条目里工具调用的参数，按调用编号；换了对话就清空。结果条目的调用行和正在运行的调用都从这里找参数：
	 * 回答条目排在它的结果之前，所以通常建结果条目的组件时，参数已经记下了。回答还没加载时找不到，只写工具名，
	 * 加载以后重建（见 shown）。
	 */
	const calls = new Map<string, CallArgs>();
	const argsOf: ArgsLookup = (callId) => calls.get(callId);
	/** 最下面一块里换掉输入框的东西：对话列表、模型列表、添加框或只读面板；没打开时为 undefined。 */
	let panel: Component | undefined;
	/**
	 * 界面自己的提示（比如命令的用法、models.json 的问题、添加成功），显示在状态栏的失败原因那一行，
	 * 盖住连接层的失败原因；下次提交或关掉列表、添加框时清除。
	 */
	let hint: Hint | undefined;

	/** 对话内容变了时，按 items 的顺序重新排列条目组件。缺口很快会补齐，"更早的历史"目前不提供，两者都不显示。 */
	function showTranscript(state: ConnectionState): void {
		if (state.conversationId !== shownConversation) {
			shownConversation = state.conversationId;
			shown.clear();
			calls.clear();
		}
		const view: TranscriptView | undefined = state.view;
		if (view?.items === shownItems && state.attachedNotes === shownNotes) return;
		shownItems = view?.items;
		shownNotes = state.attachedNotes;
		transcript.clear();
		for (const item of shownItems ?? []) {
			if (item.kind !== "entry") continue;
			rememberCalls(item.entry, calls);
			const notes = item.entry.kind === "pi.user" ? state.attachedNotes.get(item.entry.id) : undefined;
			let cached = shown.get(item.entry.id);
			if (
				cached === undefined ||
				(cached.missing !== undefined && calls.has(cached.missing)) ||
				cached.notes !== notes
			) {
				const component = entryView(item.entry, argsOf);
				cached = {
					component: new Spaced(notes === undefined ? component : stacked(component, attachedNotesView(notes))),
					missing: missingCall(item.entry, calls),
					notes,
				};
				shown.set(item.entry.id, cached);
			}
			transcript.addChild(cached.component);
		}
	}

	/** 按连接的状态更新各区域，再请求重绘（pi-tui 会合并频繁的重绘请求）。 */
	function update(state: ConnectionState): void {
		showTranscript(state);
		live.update(liveAnswer(state));
		liveTools.update(state, argsOf);
		queue.update(state);
		status.setText(statusText(state, hint));
		tui.requestRender();
	}

	/** 把没有发出的文字按粘贴的方式放回输入框，长文字显示成 [paste #1 …] 标记。 */
	function restore(text: string): void {
		// 不用 setText：它把全文铺进输入框，之后每按一次键都要重排全文，约 1 MB 时每次要 0.3 秒。
		editor.handleInput(`\x1b[200~${text}\x1b[201~`);
	}

	/**
	 * 读出对话列表，在输入框的位置显示，选中当前对话；回车切换过去。读取失败时原因由连接显示在状态栏。
	 * 列表是打开那一刻的状态，打开期间不刷新；标题列的宽度也按打开时的终端宽度定。
	 */
	async function openList(): Promise<void> {
		const items = await connection.list();
		if (items === undefined || panel !== undefined) return;
		const current = connection.state.conversationId;
		const now = Date.now();
		const selected = items.findIndex((item) => item.conversationId === current);
		showList(
			items.map((item) => conversationItem(item, current, now)),
			Math.max(selected, 0),
			LIST_NOTE_COLUMNS,
			(item) => void connection.switchTo(Number(item.value)),
		);
	}

	/**
	 * 读出模型列表，在输入框的位置显示，选中当前模型，当前模型不在列表里时选中第一个；回车换成选中的模型。
	 * models.json 有问题时，列表打开期间在状态栏列出问题。读取失败时原因由连接显示在状态栏。列表打开期间不刷新。
	 */
	async function openModelList(target: "chat" | "dream"): Promise<void> {
		const result = await connection.models();
		if (result === undefined || panel !== undefined) return;
		const { items, problems } = result;
		if (items.length === 0) {
			// 运行中改过的 models.json 里，厂商可能都没有对话模型（比如只有 typesafe）。不打开空列表。
			// 文件又写错了时先列出问题：这时的模型来自上次读成功的那份，开发者要改的是写错的地方。
			const text = problems === undefined ? NO_MODELS_TEXT : `${problemsText(problems)}\n${NO_MODELS_TEXT}`;
			hint = { text, tone: "error" };
		} else {
			const current = target === "dream" ? result.dreamModel : currentModel(connection.state);
			const selected = items.findIndex((model) => sameModel(model, current));
			const title =
				target === "dream"
					? `记忆整理模型（所有对话共用） · ${current === undefined ? "未设置" : modelName(current)}`
					: undefined;
			showList(
				items.map((model, index) => modelItem(model, index, current)),
				Math.max(selected, 0),
				MODEL_NOTE_COLUMNS,
				(item) => {
					const chosen = items[Number(item.value)];
					if (chosen === undefined) return;
					// 整理模型按回车时的选择保存。聊天模型随推送更新，和回车这一刻的当前模型比。
					if (target === "dream") void selectDreamModel(chosen);
					else if (!sameModel(chosen, currentModel(connection.state))) void connection.setModel(chosen);
				},
				title,
			);
			if (problems !== undefined) hint = { text: problemsText(problems), tone: "error" };
		}
		update(connection.state);
	}

	/** 整理模型没有对话推送，等后端确认保存后再提示。 */
	async function selectDreamModel(model: ModelRef | null): Promise<void> {
		if (!(await connection.setDreamModel(model)) || panel !== undefined) return;
		hint = {
			text:
				model === null
					? "已关闭所有对话的记忆整理，保留已有记忆"
					: `已设置记忆整理模型 ${modelName(model)}（所有对话共用）`,
			tone: "notice",
		};
		update(connection.state);
	}

	/**
	 * /model add：没连上时提示；连着时在输入框的位置打开添加框。填好后关掉添加框，再发出添加请求。
	 * 按 Esc 关掉添加框时中止 cancelled：识别地址的结果迟到时不管，也不改状态栏。
	 */
	function openAddBox(): void {
		if (connection.state.status !== "connected") {
			// 令牌被拒以后，状态栏一直留着被拒的说明，不用这条提示盖掉它。
			if (connection.state.status !== "rejected") hint = { text: "没有连上后端，无法添加厂商", tone: "error" };
			return;
		}
		const cancelled = new AbortController();
		const box = new AddProviderBox({
			resolve: (baseUrl) => connection.resolveProvider(baseUrl, cancelled.signal),
			submit(entry) {
				closePanel();
				void addProvider(entry);
			},
			cancel() {
				cancelled.abort();
				closePanel();
			},
			changed: () => tui.requestRender(),
		});
		showPanel(box);
	}

	/**
	 * /usage（阶段文档 B-8 的 6.2）：读出所有对话的用量合计，和当前对话的账本一起写成几行，在输入框的位置用只读面板显示。
	 * 读取失败时原因由连接显示在状态栏。显示的是打开那一刻的用量，打开期间不刷新。
	 */
	async function openUsage(): Promise<void> {
		const total = await connection.usage();
		if (total === undefined || panel !== undefined) return;
		const state = connection.state;
		const lines = usageLines(state.conversationId, currentUsage(state), total);
		showPanel(new InfoPanel(lines, { note: USAGE_NOTE, close: closePanel }));
	}

	/**
	 * /tasks（阶段文档 B-8 的 6.3）：读出所有对话里还没做完的后台的活，按为哪个对话干活分组写成几行，在输入框的位置用只读面板显示。
	 * 只看不操作。读取失败时原因由连接显示在状态栏。显示的是打开那一刻的样子，打开期间不刷新。
	 */
	async function openTasks(): Promise<void> {
		const result = await connection.tasks();
		if (result === undefined || panel !== undefined) return;
		showPanel(new InfoPanel(tasksLines(result), { close: closePanel }));
	}

	/** 重载可能要等外部服务。用户关掉等待面板后，迟到的结果不能再抢走输入焦点。 */
	async function openMcp(): Promise<void> {
		const waiting = new InfoPanel(["正在重载所有对话共用的 MCP 服务…", "关闭面板不会中止后端重载。"], {
			close: closePanel,
		});
		showPanel(waiting);
		const result = await connection.mcp();
		if (panel !== waiting) return;
		if (result === undefined) closePanel();
		else showPanel(new InfoPanel(mcpLines(result), { close: closePanel }));
	}

	/** 发出添加请求：成功时用灰色提示添加或更新了哪个厂商；失败时原因由连接显示在状态栏。不自动换模型。 */
	async function addProvider(entry: NewProvider): Promise<void> {
		const result = await connection.addProvider(entry);
		if (result === undefined) return;
		const done = result.created ? "已添加" : "已更新";
		hint = { text: `${done}厂商 ${result.provider}，用 /model 切换`, tone: "notice" };
		update(connection.state);
	}

	/**
	 * 在输入框的位置打开选择列表，选中第 selected 项。左列按最长的一项定宽，最宽到终端宽度减去 noteColumns（留给右边的说明）。
	 * 回车时先关掉列表，再把选中的一项交给 onSelect；Esc 只关列表。
	 */
	function showList(
		items: SelectItem[],
		selected: number,
		noteColumns: number,
		onSelect: (item: SelectItem) => void,
		title?: string,
	): void {
		const opened = new SelectList(items, LIST_ROWS, EDITOR_THEME.selectList, {
			minPrimaryColumnWidth: 12,
			maxPrimaryColumnWidth: Math.max(12, terminal.columns - noteColumns),
		});
		opened.setSelectedIndex(selected);
		opened.onSelect = (item) => {
			closePanel();
			onSelect(item);
		};
		opened.onCancel = closePanel;
		showPanel(opened, title);
	}

	/** 把 component 放进最下面一块，换掉输入框，按键交给它。 */
	function showPanel(component: Component, title?: string): void {
		panel = component;
		bottom.clear();
		if (title !== undefined) bottom.addChild(new Text(title, 0, 0));
		bottom.addChild(component);
		tui.setFocus(component);
		tui.requestRender();
	}

	/** 关掉列表、添加框或只读面板，换回输入框；打开期间状态栏上的提示（比如 models.json 的问题）一起清除。 */
	function closePanel(): void {
		panel = undefined;
		hint = undefined;
		bottom.clear();
		bottom.addChild(editor);
		tui.setFocus(editor);
		update(connection.state);
	}

	const quit = Promise.withResolvers<void>();
	// 按键先经过这里，再交给输入框、列表、添加框或只读面板：Ctrl+C 退出，Esc 中止。
	// 列表、添加框、只读面板或命令菜单打开时，Esc 交给它们，只关掉它们，不中止回答。
	// 支持 Kitty 键盘协议的终端还会报告按键松开；pi-tui 只替输入框滤掉它，这里要自己跳过，免得一次按键算两次。
	tui.addInputListener((data) => {
		if (isKeyRelease(data)) return undefined;
		if (matchesKey(data, Key.ctrl("c"))) {
			quit.resolve();
			return { consume: true };
		}
		if (matchesKey(data, Key.escape) && panel === undefined && !editor.isShowingAutocomplete()) {
			void connection.abort();
			return { consume: true };
		}
		return undefined;
	});
	// 输入框提交时已经去掉首尾空白并清空了自己；空输入不发。发过的消息和执行过的命令都可以用 ↑↓ 翻出来。
	editor.onSubmit = (text) => {
		if (text === "") return;
		const previousHint = hint;
		hint = undefined;
		const command = parseCommand(text);
		switch (command.kind) {
			case "message":
				if (connection.send(text)) editor.addToHistory(text);
				// 没有发出（比如消息太长，原因显示在状态栏）：放回输入框。
				else restore(text);
				break;
			case "badArgs":
				hint = { text: command.hint, tone: "error" };
				restore(text);
				break;
			case "new":
				editor.addToHistory(text);
				void connection.create();
				break;
			case "list":
				editor.addToHistory(text);
				void openList();
				break;
			case "switch":
				editor.addToHistory(text);
				if (command.conversationId === undefined) void openList();
				else void connection.switchTo(command.conversationId);
				break;
			case "model":
				editor.addToHistory(text);
				if (command.model === undefined) void openModelList("chat");
				else void connection.setModel(command.model);
				break;
			case "dreamModel":
				editor.addToHistory(text);
				if (command.off) void selectDreamModel(null);
				else void openModelList("dream");
				break;
			case "addProvider":
				// 命令本身进历史；添加框里填的内容不进。
				editor.addToHistory(text);
				openAddBox();
				break;
			case "usage":
				editor.addToHistory(text);
				void openUsage();
				break;
			case "tasks":
				editor.addToHistory(text);
				void openTasks();
				break;
			case "mcp":
				editor.addToHistory(text);
				void openMcp();
				break;
		}
		if (hint !== previousHint) update(connection.state);
	};
	tui.setFocus(editor);
	tui.start();
	update(connection.state);

	return {
		update,
		quit: quit.promise,
		async stop() {
			// 先读掉还没处理的输入，免得按键释放之类的事件漏到外面的 shell（pi-coding-agent 也这样做）。
			await terminal.drainInput(1000);
			tui.stop();
		},
	};
}
