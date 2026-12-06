// tga cli 的界面：pi-tui 的主屏模式，保留终端原有的滚动记录。
// 从上到下依次是对话内容、正在生成的回答、排队和待发的消息、状态栏、输入框（/list 时换成对话列表）。只通过 Connection 拿数据、发请求。
import type { TranscriptItem, TranscriptView } from "@earendil-works/pi-durable";
import {
	type Component,
	Container,
	Editor,
	isKeyRelease,
	Key,
	matchesKey,
	SelectList,
	type Terminal,
	Text,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import { commandAutocomplete, parseCommand } from "../commands.ts";
import type { Connection, ConnectionState } from "../connection.ts";
import { AnswerView, conversationItem, EDITOR_THEME, entryView, liveAnswer, queueText, statusText } from "./render.ts";

/** 对话列表最多显示几行，多了可以滚动。 */
const LIST_ROWS = 10;

/**
 * 对话列表里留给右边说明的列数。说明最长是"当前 · 回答中 · 2026-11-02"，26 列；
 * 再加上 pi-tui 选择列表的选中标记和留白，共 30 列。标题列按最长的标题定宽，最宽到终端宽度减去这些。
 */
const LIST_NOTE_COLUMNS = 30;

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
	/** 最下面一块：平时是输入框，/list 时换成对话列表。 */
	const bottom = new Container();
	bottom.addChild(editor);
	for (const component of [transcript, new Spaced(live), new Spaced(queue), new Spaced(status), bottom]) {
		tui.addChild(component);
	}

	/** 显示过的条目组件，按条目编号。条目提交后不再变化，组件可以一直复用；换了对话就清空。 */
	const shown = new Map<number, Component>();
	let shownItems: readonly TranscriptItem[] | undefined;
	let shownConversation: number | undefined;
	/** 打开着的对话列表；没打开时为 undefined。 */
	let list: SelectList | undefined;
	/** 界面自己的提示（比如命令的用法），显示在状态栏的失败原因那一行；下次提交时清除。 */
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
	 * 读出对话列表，在输入框的位置显示；读取失败时原因由连接显示在状态栏。
	 * 列表是打开那一刻的状态，打开期间不刷新；标题列的宽度也按打开时的终端宽度定。
	 */
	async function openList(): Promise<void> {
		const items = await connection.list();
		if (items === undefined || list !== undefined) return;
		const current = connection.state.conversationId;
		const now = Date.now();
		const opened = new SelectList(
			items.map((item) => conversationItem(item, current, now)),
			LIST_ROWS,
			EDITOR_THEME.selectList,
			{ minPrimaryColumnWidth: 12, maxPrimaryColumnWidth: Math.max(12, terminal.columns - LIST_NOTE_COLUMNS) },
		);
		const index = items.findIndex((item) => item.conversationId === current);
		if (index >= 0) opened.setSelectedIndex(index);
		opened.onSelect = (item) => {
			closeList();
			void connection.switchTo(Number(item.value));
		};
		opened.onCancel = closeList;
		list = opened;
		bottom.clear();
		bottom.addChild(opened);
		tui.setFocus(opened);
		tui.requestRender();
	}

	/** 关掉对话列表，换回输入框。 */
	function closeList(): void {
		list = undefined;
		bottom.clear();
		bottom.addChild(editor);
		tui.setFocus(editor);
		tui.requestRender();
	}

	const quit = Promise.withResolvers<void>();
	// 按键先经过这里，再交给输入框或对话列表：Ctrl+C 退出，Esc 中止。
	// 对话列表或命令菜单打开时，Esc 交给它们，只关列表或菜单，不中止回答。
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
