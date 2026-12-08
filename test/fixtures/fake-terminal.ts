// 测试用：实现 pi-tui 的 Terminal 接口的假终端。宽 80 列，高默认 50 行；记下界面写出的全部内容，用 type() 模拟按键。
import type { Terminal } from "@earendil-works/pi-tui";

export class FakeTerminal implements Terminal {
	readonly columns = 80;
	readonly rows: number;
	readonly kittyProtocolActive = false;
	/** 界面写出的全部内容，包括控制序列。 */
	output = "";
	#onInput: ((data: string) => void) | undefined;

	/** rows 是终端的行数，测试内容高过一屏的情况时调小。 */
	constructor(rows = 50) {
		this.rows = rows;
	}

	/** 界面启动时调用，记下处理输入的函数。 */
	start(onInput: (data: string) => void): void {
		this.#onInput = onInput;
	}

	/** 界面停止时调用。 */
	stop(): void {
		this.#onInput = undefined;
	}

	/** 模拟一次按键或一段输入，比如 "你好"、"\r"（回车）、"\x1b"（Esc）、"\x03"（Ctrl+C）。 */
	type(data: string): void {
		this.#onInput?.(data);
	}

	/** 没有真实的输入要读掉。 */
	async drainInput(): Promise<void> {}

	/** 记下界面写出的内容。 */
	write(data: string): void {
		this.output += data;
	}

	/** 以下光标、标题等操作对假终端没有意义。 */
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
	setProgramStatus(): void {}
}
