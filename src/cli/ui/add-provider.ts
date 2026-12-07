// tga cli 的添加框：/model add 时放在输入框的位置，依次填接口地址、密钥和模型 ID（只有自定义厂商才填）。
// 只管填写和显示，识别地址和添加厂商交给调用方。填的内容不进输入框的历史；密钥填完后不再显示。
import { type Component, type Focusable, Input, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ResultValue } from "../../protocol/messages.ts";
import type { NewProvider } from "../connection.ts";
import { gray } from "./render.ts";

/** 接口地址对应的厂商。 */
type Resolved = ResultValue["resolveProvider"];

export type AddProviderOptions = {
	/** 识别接口地址对应的厂商；认不出时返回 undefined，原因由调用方显示。 */
	resolve(baseUrl: string): Promise<Resolved | undefined>;
	/** 要填的都填好了。调用方负责关掉添加框。 */
	submit(entry: NewProvider): void;
	/** 按了 Esc。调用方负责关掉添加框。 */
	cancel(): void;
	/** 显示的内容在按键以外的时候变了（识别地址的结果回来了），请调用方重画。 */
	changed(): void;
};

/**
 * 添加框：最上面一行灰色说明，下面是填好的项，最后是正在填的一项。每项是一个单行输入，回车进入下一项，
 * 空着回车不动，填的内容去掉首尾空白。识别地址期间再按回车不重复发请求；提交或取消以后，按键和迟到的结果都不管。
 */
export class AddProviderBox implements Component, Focusable {
	readonly #options: AddProviderOptions;
	/** 填好的项，每项一段。 */
	readonly #done: string[] = [];
	/** 正在填的一项。每一项换一个新的输入框，提示文字跟着换。 */
	#input: Input;
	#focused = false;
	#baseUrl = "";
	#provider: Resolved | undefined;
	#apiKey = "";
	#resolving = false;
	#finished = false;

	constructor(options: AddProviderOptions) {
		this.#options = options;
		this.#input = this.#newInput("接口地址：", "例如 https://api.deepseek.com", (value) => {
			void this.#enterBaseUrl(value);
		});
	}

	/** 有没有焦点：由 pi-tui 设置，转给正在填的输入框，让它显示光标。 */
	get focused(): boolean {
		return this.#focused;
	}

	set focused(value: boolean) {
		this.#focused = value;
		this.#input.focused = value;
	}

	/** 按键交给正在填的输入框：回车和 Esc 由它转回来处理。 */
	handleInput(data: string): void {
		if (!this.#finished) this.#input.handleInput(data);
	}

	/** 说明、填好的项（太长时折行）、正在填的一项。 */
	render(width: number): string[] {
		const lines = wrapTextWithAnsi(gray("添加厂商：回车填下一项，Esc 取消"), width);
		for (const text of this.#done) lines.push(...wrapTextWithAnsi(text, width));
		lines.push(...this.#input.render(width));
		return lines;
	}

	/** 主题或宽度变了：交给输入框。 */
	invalidate(): void {
		this.#input.invalidate();
	}

	/** 新建一项的输入框：回车时去掉首尾空白，空的不管；Esc 取消整个添加框。 */
	#newInput(prompt: string, placeholder: string | undefined, onValue: (value: string) => void): Input {
		const input = new Input({ prompt, placeholder, placeholderStyle: gray });
		input.onSubmit = (value) => {
			const text = value.trim();
			if (text !== "") onValue(text);
		};
		input.onEscape = () => {
			this.#finished = true;
			this.#options.cancel();
		};
		input.focused = this.#focused;
		return input;
	}

	/** 填好接口地址：先识别是哪个厂商，认出来了再填密钥；认不出就停在这一项，改了可以再回车。 */
	async #enterBaseUrl(baseUrl: string): Promise<void> {
		if (this.#resolving) return;
		this.#resolving = true;
		const provider = await this.#options.resolve(baseUrl);
		this.#resolving = false;
		if (provider === undefined || this.#finished) return;
		this.#baseUrl = baseUrl;
		this.#provider = provider;
		const kind = provider.builtin ? "内置厂商" : "自定义厂商";
		this.#done.push(`接口地址：${baseUrl}（${kind} ${provider.provider}）`);
		this.#input = this.#newInput("密钥：", undefined, (apiKey) => this.#enterApiKey(apiKey));
		this.#options.changed();
	}

	/** 填好密钥：这一项只显示"已填写"。内置厂商到此为止，自定义厂商接着填模型 ID。 */
	#enterApiKey(apiKey: string): void {
		this.#apiKey = apiKey;
		this.#done.push("密钥：已填写");
		if (this.#provider?.builtin === true) {
			this.#finish({ baseUrl: this.#baseUrl, apiKey });
			return;
		}
		this.#input = this.#newInput("模型 ID：", "多个用空格分开", (text) => this.#enterModelIds(text));
	}

	/** 填好模型 ID：按空白分开，重复的只算一个。 */
	#enterModelIds(text: string): void {
		const modelIds = [...new Set(text.split(/\s+/))];
		this.#finish({ baseUrl: this.#baseUrl, apiKey: this.#apiKey, modelIds });
	}

	/** 都填好了：交给调用方，之后不再接收按键。 */
	#finish(entry: NewProvider): void {
		this.#finished = true;
		this.#options.submit(entry);
	}
}
