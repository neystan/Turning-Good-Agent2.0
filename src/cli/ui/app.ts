// tga cli 的界面：pi-tui 的主屏模式，保留终端原有的滚动记录。
// 从上到下依次是对话内容、正在生成的回答、排队和待发的消息、状态栏、输入框（/list 时换成对话列表，/model 时换成模型列表）。
// 只通过 Connection 拿数据、发请求。
import type { TranscriptItem, TranscriptView } from "@earendil-works/pi-durable";
import {
	type Component,
	Container,
	Editor,
	isKeyRelease,
	Key,
	matchesKey,
	type SelectItem,
	SelectList,
	type Terminal,
	Text,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import { commandAutocomplete, parseCommand } from "../commands.ts";
import type { Connection, ConnectionState } from "../connection.ts";
import {
	AnswerView,
	conversationItem,
	currentModel,
	EDITOR_THEME,
	entryView,
	liveAnswer,
	modelItem,
	problemsText,
	queueText,
	sameModel,
	statusText,
} from "./render.ts";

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

/** 在 terminal 上打开界面。connection 的状态变化由调用方转给 update()。 */
export function startApp(terminal: Terminal, connection: Connection): App {
	const tui = new TuiMainScreen(terminal);
	const transcript = new Container();
	const live = new AnswerView();
	const queue = new Text("", 0, 0);
	const status = new Text("", 0, 0);
	const editor = new Editor(tui, EDITOR_THEME);
	editor.setAutocompleteProvider(commandAutocomplete());
	/** 最下面一块：平时是输入框，/list、/model 时换成列表。 */
	const bottom = new Container();
	bottom.addChild(editor);
	for (const component of [transcript, new Spaced(live), new Spaced(queue), new Spaced(status), bottom]) {
		tui.addChild(component);
	}

	/** 显示过的条目组件，按条目编号。条目提交后不再变化，组件可以一直复用；换了对话就清空。 */
	const shown = new Map<number, Component>();
	let shownItems: readonly TranscriptItem[] | undefined;
	let shownConversation: number | undefined;
	/** 打开着的对话列表或模型列表；没打开时为 undefined。 */
	let list: SelectList | undefined;
	/**
	 * 界面自己的提示（比如命令的用法、models.json 的问题），显示在状态栏的失败原因那一行，盖住连接层的失败原因；
	 * 下次提交或关掉列表时清除。
	 */
	let hint: string | undefined;

	/** 对话内容变了时，按 items 的顺序重新排列条目组件。缺口很快会补齐，"更早的历史"目前不提供，两者都不显示。 */
	function showTranscript(state: ConnectionState): void {
		if (state.conversationId !== shownConversation) {
			shownConversation = state.conversationId;
			shown.clear();
		}
		const view: TranscriptView | undefined = state.view;
		if (view?.items === shownItems) return;
		shownItems = view?.items;
		transcript.clear();
		for (const item of shownItems ?? []) {
			if (item.kind !== "entry") continue;
			let component = shown.get(item.entry.id);
			if (component === undefined) {
				component = new Spaced(entryView(item.entry));
				shown.set(item.entry.id, component);
			}
			transcript.addChild(component);
		}
	}

	/** 按连接的状态更新各区域，再请求重绘（pi-tui 会合并频繁的重绘请求）。 */
	function update(state: ConnectionState): void {
		showTranscript(state);
		live.update(liveAnswer(state));
		queue.setText(queueText(state));
		status.setText(statusText(hint === undefined ? state : { ...state, error: hint }));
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
		if (items === undefined || list !== undefined) return;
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
	async function openModelList(): Promise<void> {
		const result = await connection.models();
		if (result === undefined || list !== undefined) return;
		const { items, problems } = result;
		if (items.length === 0) {
			// 运行中改过的 models.json 里，厂商可能都没有对话模型（比如只有 typesafe）。不打开空列表。
			hint = NO_MODELS_TEXT;
		} else {
			const current = currentModel(connection.state);
			const selected = items.findIndex((model) => sameModel(model, current));
			showList(
				items.map((model, index) => modelItem(model, index, current)),
				Math.max(selected, 0),
				MODEL_NOTE_COLUMNS,
				(item) => {
					const chosen = items[Number(item.value)];
					// 和选中这一刻的当前模型比：选中的就是当前模型时只关列表。
					if (chosen !== undefined && !sameModel(chosen, currentModel(connection.state))) {
						void connection.setModel(chosen);
					}
				},
			);
			if (problems !== undefined) hint = problemsText(problems);
		}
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
	): void {
		const opened = new SelectList(items, LIST_ROWS, EDITOR_THEME.selectList, {
			minPrimaryColumnWidth: 12,
			maxPrimaryColumnWidth: Math.max(12, terminal.columns - noteColumns),
		});
		opened.setSelectedIndex(selected);
		opened.onSelect = (item) => {
			closeList();
			onSelect(item);
		};
		opened.onCancel = closeList;
		list = opened;
		bottom.clear();
		bottom.addChild(opened);
		tui.setFocus(opened);
		tui.requestRender();
	}

	/** 关掉列表，换回输入框；列表打开期间状态栏上的提示（models.json 的问题）一起清除。 */
	function closeList(): void {
		list = undefined;
		hint = undefined;
		bottom.clear();
		bottom.addChild(editor);
		tui.setFocus(editor);
		update(connection.state);
	}

	const quit = Promise.withResolvers<void>();
	// 按键先经过这里，再交给输入框或列表：Ctrl+C 退出，Esc 中止。
	// 对话列表、模型列表或命令菜单打开时，Esc 交给它们，只关列表或菜单，不中止回答。
	// 支持 Kitty 键盘协议的终端还会报告按键松开；pi-tui 只替输入框滤掉它，这里要自己跳过，免得一次按键算两次。
	tui.addInputListener((data) => {
		if (isKeyRelease(data)) return undefined;
		if (matchesKey(data, Key.ctrl("c"))) {
			quit.resolve();
			return { consume: true };
		}
		if (matchesKey(data, Key.escape) && list === undefined && !editor.isShowingAutocomplete()) {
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
			case "usage":
				hint = command.usage;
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
				if (command.model === undefined) void openModelList();
				else void connection.setModel(command.model);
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
