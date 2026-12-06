// tga cli 的界面（阶段 A-1 文档第 8.4 节）：pi-tui 的主屏模式，保留终端原有的滚动记录。
// 从上到下依次是对话内容、正在生成的回答、排队和待发的消息、状态栏、输入框。只通过 Connection 拿数据、发请求。
import type { TranscriptItem, TranscriptView } from "@earendil-works/pi-durable";
import {
	type Component,
	Container,
	Editor,
	isKeyRelease,
	Key,
	matchesKey,
	type Terminal,
	Text,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import type { Connection, ConnectionState } from "../connection.ts";
import { AnswerView, EDITOR_THEME, entryView, liveAnswer, queueText, statusText } from "./render.ts";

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
	for (const component of [transcript, new Spaced(live), new Spaced(queue), new Spaced(status), editor]) {
		tui.addChild(component);
	}

	/** 显示过的条目组件，按条目编号。条目提交后不再变化，组件可以一直复用。 */
	const shown = new Map<number, Component>();
	let shownItems: readonly TranscriptItem[] | undefined;

	/** 对话内容变了时，按 items 的顺序重新排列条目组件。缺口很快会补齐，"更早的历史"在 A-1 不提供，两者都不显示。 */
	function showTranscript(view: TranscriptView | undefined): void {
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
		showTranscript(state.view);
		live.update(liveAnswer(state));
		queue.setText(queueText(state));
		status.setText(statusText(state));
		tui.requestRender();
	}

	const quit = Promise.withResolvers<void>();
	// 按键先经过这里，再交给输入框：Ctrl+C 退出，Esc 中止。输入框自己处理回车、换行和其他编辑键。
	// 支持 Kitty 键盘协议的终端还会报告按键松开；pi-tui 只替输入框滤掉它，这里要自己跳过，免得一次按键算两次。
	tui.addInputListener((data) => {
		if (isKeyRelease(data)) return undefined;
		if (matchesKey(data, Key.ctrl("c"))) {
			quit.resolve();
			return { consume: true };
		}
		if (matchesKey(data, Key.escape)) {
			void connection.abort();
			return { consume: true };
		}
		return undefined;
	});
	// 输入框提交时已经去掉首尾空白并清空了自己；空输入不发。发过的消息可以用 ↑↓ 翻出来。
	editor.onSubmit = (text) => {
		if (text === "") return;
		if (connection.send(text)) {
			editor.addToHistory(text);
			return;
		}
		// 没有发出（比如消息太长，原因显示在状态栏）：按粘贴的方式放回输入框，长文字显示成 [paste #1 …] 标记。
		// 不用 setText：它把全文铺进输入框，之后每按一次键都要重排全文，约 1 MB 时每次要 0.3 秒。
		editor.handleInput(`\x1b[200~${text}\x1b[201~`);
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
