# 阶段 A-3：模型管理

状态：已完成（2026-12-07），已归档。本文只作历史记录，不作为开发依据：当前行为以 [SPEC.md](../../SPEC.md) 为准，代码怎么组织以 [ARCHITECTURE.md](../../ARCHITECTURE.md) 为准。

## 1. 目标

做完后，开发者能在 CLI 里用 `/model` 换当前对话的模型，用 `/model add` 添加厂商或更换密钥。手工改了 models.json 不用重启后端，用一次 `/model` 就生效。models.json 写错时，后端继续用上次读成功的配置，所有对话照常回答。

## 2. 范围

| 包含 | 不包含（去向） |
|---|---|
| 后端：重新读取 models.json；列出模型、换模型、认地址、添加厂商四种请求 | 删除厂商和模型（手工编辑 models.json） |
| CLI：`/model` 模型列表、`/model 厂商/模型` 直接切换、`/model add` 添加框 | 在模型列表里打字搜索（以后需要时） |
| 状态栏的灰色提示（添加成功） | 添加时验证密钥（CLI 不做） |
| | 自定义厂商的其他接口格式，如 anthropic-messages（以后需要时） |
| | 思考级别等其他设置（以后统一放进 config.json，DECISIONS 2026-12-03） |

## 3. 依据

- DECISIONS.md：2026-12-03"模型配置"，2026-12-05"阶段 A 的运行平台、CLI 界面库和默认模型"（默认模型），2026-12-05"云端架构与传输"（命令由后端直接执行；上云后加上 HTTPS），2026-12-06"模型管理（A-3）"。
- pi-durable 1.5.0，已在本机 `pi/` 克隆的 spec.md 和 npm 包的类型定义中核对：
  - 对话的模型存在 `pi.agent` 文档里。`Conversation.configure({ model }, context)` 在单独一次提交里改它。`pi.agent` 在视图里挂在 `docs["pi.agent"]`，状态栏已经从这里读模型，所以换了以后会随推送更新。
  - `pi.agent` 没有模型时不会用别处的默认值，回答以 `no_model` 失败；`models.getModel()` 找不到这个模型时也是 `no_model`。
  - 回答在准备请求时取模型。spec 原文：These stay fixed for this request attempt; a retry prepares again。所以换模型时，正在进行的那次请求用旧模型答完，之后的请求（包括重试）用新模型。
  - `HarnessOptions.models` 可以是一个函数，每次用到时调用它取当前的 Models。spec 原文：so a host can replace its model configuration without reopening the Harness。类型定义是 `Models | (() => Models)`。
- pi-ai 1.5.0：
  - 内置厂商大多有自己的接口地址（`Provider.baseUrl`）。qwen-token-plan 和 qwen-token-plan-individual 的地址完全相同；opencode、Azure、Bedrock、Vertex、Cloudflare 等没有固定地址。
  - 回答的消息（`AssistantMessage`）记着 `provider` 和 `model`，测试用它检查回答用的是哪个模型。
  - 标准的 API 密钥登录（`envApiKeyAuth` 的 `login`）只是收下输入的密钥，不验证。
  - openai-completions 通过 OpenAI 的 SDK 发请求，SDK 会处理地址末尾的 `/`，所以地址原样保存。
- pi-tui 1.5.0：单行输入框 `Input` 不能遮住输入的内容；选择列表 `SelectList` 只能按开头的字筛选。
- 参考 pi-coding-agent 1.5.0（npm 包里的 docs 和代码）：
  - `/model [provider/model]`：不带参数打开模型列表，只列有密钥的厂商的模型；带参数直接切换。换模型只记在当前会话里。
  - 文档原文：Opening `/model` reloads the file。它不监视文件。
  - models.json 写错时照常启动，文件里的厂商全部失效，启动时和打开 `/model` 时显示错误。它的密钥主要存在 auth.json，TGA 的只在 models.json，所以这一点不照搬（DECISIONS 2026-12-06）。
  - `/login` 收 API 密钥用单独的单行输入框，明文显示，不验证；已经有可用模型时，登录后不自动切换。

## 4. 改动的文件

| 文件 | 改动 |
|---|---|
| `src/protocol/messages.ts` | 加 `models`、`setModel`、`resolveProvider`、`addProvider` 四种请求和它们回应的类型；加错误码 `invalid_config` |
| `src/server/models.ts` | 读取和校验改成可以反复调用：返回建好的 Models，或者问题列表；启动时有问题照旧拒绝启动。新增地址对应厂商、算出添加后的文件内容 |
| `src/server/model-config.ts`（新） | 运行中的模型配置：持有当前的 Models，重新读取（写错时保留旧的），添加厂商（写到临时文件再替换）；读和写排队依次进行 |
| `src/server/harness.ts` | Harness 的 `models` 改成函数，每次取当前的 Models |
| `src/server/serve.ts` | 启动时建好模型配置，交给 Harness 和请求处理 |
| `src/server/handlers.ts` | 处理四种新请求 |
| `src/cli/commands.ts` | 解析 `/model`、`/model 厂商/模型`、`/model add`；命令菜单加上 `/model` |
| `src/cli/connection.ts` | 发四种新请求 |
| `src/cli/ui/app.ts` | 在输入框的位置显示模型列表和添加框；灰色提示 |
| `src/cli/ui/add-provider.ts`（新） | 添加框：依次填三项、显示填好的项；识别地址和添加交给 app.ts |
| `src/cli/ui/render.ts` | 模型列表每行的文字；状态栏的灰色提示 |
| `src/cli/cli.ts` | 帮助里加上 `/model` |

## 5. 后端

### 5.1 重新读取 models.json

- 启动时读第一次，和现在一样；运行中，收到 `models`、`setModel` 时先重新读。`addProvider` 写入后直接换上写入的那份（5.5）。
- 读取和校验的规则和启动时完全一样（SPEC 第 4 节）。
- 成功：用新文件建一份新的 Models，整份换掉旧的。之后的请求用新的；正在进行的请求不受影响。
- 失败（找不到文件、JSON 写错、字段不对）：继续用上次读成功的那份。
  - 问题列表随 `models` 的回应带给 CLI，每条是"字段位置：原因"，不带字段的值。
  - 后端日志写一行"重新读取 models.json 失败，仍在用上次读成功的配置"，后面附上问题列表。
- 启动时文件有问题：和现在一样拒绝启动。"第一个厂商必须有对话模型"只在启动时检查，因为默认模型只在启动时用。
- 重新读取和添加排队依次进行，不会交错。

### 5.2 列出模型（models）

1. 重新读取（5.1）。
2. 按 models.json 里厂商的顺序，列出每个厂商的对话模型：内置厂商按 pi-ai 内置目录的顺序，自定义厂商按文件里 `models` 的顺序。
3. 回 `{ items, problems? }`。重新读取失败时带上 `problems`，这时 `items` 是上次读成功的配置里的模型。

### 5.3 换模型（setModel）

1. 找对话，找不到回 `not_found`。
2. 重新读取（5.1）。
3. 当前配置里没有这个模型：回 `not_found`，说明"没有模型 厂商/模型"；如果刚才重新读取失败了，说明后面加上"（models.json 有问题，用 /model 看看）"。
4. 用 `Conversation.configure({ model })` 改这个对话的模型，回 `null`。

对话正在回答时也照做：正在进行的那次请求用旧模型答完，之后的请求用新模型。

### 5.4 认地址（resolveProvider）

这里的规则 `addProvider` 也用：

1. 去掉首尾空白后按网址解析，协议必须是 http 或 https；否则回 `bad_request`，说明"接口地址要以 http:// 或 https:// 开头"。
2. 取主机名（带端口时连端口一起，比如 `localhost:11434`），和每个有固定地址的内置厂商的主机名比，不看路径：
   - 对上一个：内置厂商，厂商名就是它的 ID，例如 `https://api.deepseek.com/v1` 对应 deepseek；
   - 对上多个：回 `bad_request`，说明"这个地址对应多个内置厂商：qwen-token-plan、qwen-token-plan-individual，请在 models.json 里手工写明用哪一个"；
   - 都对不上：自定义厂商，厂商名就是主机名。
3. 回 `{ provider, builtin }`。不读也不写文件。

### 5.5 添加厂商（addProvider）

1. 按 5.4 认地址。内置厂商带了 `modelIds`，或者自定义厂商没带 `modelIds`：回 `bad_request`。
2. 读出当前的 models.json 并校验。有问题：回 `invalid_config`，说明里列出问题，不写入。
3. 算出新的内容：
   - 内置厂商：`providers[厂商 ID] = { apiKey }`。
   - 新的自定义厂商：`providers[主机名] = { baseUrl, apiKey, api: "openai-completions", models: [{ id }, …] }`，地址原样写入。
   - 已有的自定义厂商：换成新的 `baseUrl` 和 `apiKey`；`models` 里原有的各项保留，包括手工写的上下文长度等，文件里还没有的模型 ID 加在后面；`api` 不变。
   - 新厂商加在 `providers` 的最后，已有的厂商留在原来的位置。默认模型取第一个厂商，所以添加不会改变默认模型。
4. 新内容先按启动时的规则校验一遍，不通过就不写。
5. 写入：
   - 先写到同一目录的临时文件，再改名替换 models.json。写到一半断电时，原文件还是完整的。
   - 临时文件的权限是 0600，只有自己能读写；Windows 上这个设置不起作用。
   - 按两格缩进排版，末尾换行。
   - 写入失败时删掉临时文件，回 `internal`，原因写进后端日志（日志不带文件内容）。
6. 换上第 4 步检查过的那份配置（和写进文件的内容相同），新厂商马上能用；不再读一遍文件，免得中间被手工改动插进来。回 `{ provider, created }`，`created` 表示是不是新加的厂商。

密钥只在这个请求里出现：后端不把它写进日志，回应和报错里也不带。

### 5.6 不变的部分

- `watch`、`unwatch`、`submit`、`abort`、`entries`、`create`、`list` 不变。`create` 照旧沿用 `modelFrom` 那个对话当前的模型，所以换过模型以后用 `/new`，新对话用的是换过的模型。
- 启动时照旧确保根对话存在，启动信息里照旧打印根对话的模型。

## 6. 协议

在 SPEC 5.2 的请求里加四种：

```ts
  | { type: "models"; id: string }
  | { type: "setModel"; id: string; conversationId: number; model: { provider: string; modelId: string } }
  | { type: "resolveProvider"; id: string; baseUrl: string }
  | { type: "addProvider"; id: string; baseUrl: string; apiKey: string; modelIds?: string[] }
```

- `provider`、`modelId`、`baseUrl`、`apiKey`：非空字符串。`modelIds`：至少一项，每项非空。
- 出现其他字段就拒绝，和已有的请求一样。

成功时的 `value`：

```ts
models: { items: ModelRef[]; problems?: string[] }   // problems：重新读取失败时的问题列表
setModel: null
resolveProvider: { provider: string; builtin: boolean }
addProvider: { provider: string; created: boolean }  // created：是不是新加的厂商

type ModelRef = { provider: string; modelId: string };
```

错误：新增 `invalid_config`，表示 models.json 有问题、不能添加；`setModel` 找不到对话或模型时回 `not_found`；其余同 SPEC 5.5。

## 7. CLI

### 7.1 命令

- `/model`：打开模型列表（7.2）。
- `/model 厂商/模型`：直接切换。在第一个 `/` 处分开，厂商名里没有 `/`，模型 ID 里可以有，比如 OpenRouter 的 `anthropic/claude-…`。
- `/model add`：添加厂商（7.3）。
- 其他写法，比如 `/model deepseek`、`/model add 多余的字`：提示"用法：/model [厂商/模型]，或 /model add"，不发送。
- 命令菜单加上 `/model`，说明是"切换模型；/model add 添加厂商"。
- 执行过的命令照旧进输入框的历史；`/model add` 之后在添加框里填的内容不进。

### 7.2 模型列表和切换

- 打开列表的前提：已连接，否则提示"没有连上后端，无法读取模型列表"。
- 发 `models`，收到后在输入框的位置显示选择列表，和 `/list` 一样：
  - 每行是 `厂商/模型`，当前模型右边用灰色标"当前"；
  - 打开时选中当前模型；当前模型不在列表里时（比如已经从 models.json 删掉），选中第一个；
  - 最多显示 10 行，多了可以滚动；不做搜索；
  - ↑↓ 选，回车切换，Esc 关闭；选中的是当前模型时直接关闭（和回车那一刻的当前模型比，列表打开期间模型可能被别处换过）；
  - 列表打开期间，Esc 只关列表，不中止回答。
- 回应里有 `problems` 时，列表打开期间，状态栏用红字显示"models.json 有问题，仍在用上次读成功的配置："，下面每个问题一行；关掉列表时清除，免得盖住随后换模型失败的原因。
- 一个模型也没有时（运行中把 models.json 改成只剩没有对话模型的厂商，比如 typesafe），不打开列表，提示"没有可选的模型：models.json 里的厂商都没有对话模型"。
- 读取失败时提示"读取模型列表失败：原因"。
- 切换：发 `setModel`，对话编号填当前对话。
  - 前提：已连接，并且没有新建或切换对话正在进行，否则提示"没有连上后端，无法切换模型"或"正在切换对话，稍后再试"。有消息还没确认送达时也可以换，因为换模型不改变消息发给哪个对话。
  - 成功后，状态栏的模型名随推送更新。
  - 失败时提示"切换模型失败：原因"，`not_found` 时直接显示后端的说明。
  - 发出后没收到回应就断线：提示"切换模型失败：连接断开，不确定是否已经切换，重连后看状态栏"。重连成功时这行提示清除，状态栏显示的就是实际的模型。
- `/model 厂商/模型` 直接发 `setModel`，前提和提示同上。

### 7.3 添加厂商（/model add）

- 前提：已连接，否则提示"没有连上后端，无法添加厂商"。
- 在输入框的位置显示添加框，依次填三项。每项是一个单行输入框，回车进入下一项，空着回车不动；三项都去掉首尾空白。
  1. **接口地址**，例如 `https://api.deepseek.com`。回车后发 `resolveProvider`：
     - 失败（地址不对、对应多个内置厂商、连接断开）：状态栏用红字显示原因，停在这一项，改了可以再回车。认不出地址时直接显示后端的说明；断线时是"识别接口地址失败：连接断开"；
     - 识别期间再按回车不重复发请求；识别期间按 Esc，结果回来也不管；
     - 成功：这一项显示成"接口地址：<地址>（内置厂商 deepseek）"或"接口地址：<地址>（自定义厂商 proxy.example.com）"。
  2. **密钥**：输入时明文显示。回车后，这一项只显示"密钥：已填写"。
  3. **模型 ID**：只有自定义厂商才有这一项。多个用空格分开，重复的只算一个。
- 填完后发 `addProvider`，同时关闭添加框：
  - 成功：状态栏用灰色提示"已添加厂商 X，用 /model 切换"；厂商原来就有时是"已更新厂商 X，用 /model 切换"。不自动切换。
  - 失败：红字提示"添加厂商失败：原因"；`invalid_config` 时下面列出 models.json 的问题。
  - 没收到回应就断线：提示"添加厂商失败：连接断开，不确定是否已经保存，用 /model 看看"。
- 任何时候按 Esc：关闭添加框，什么都不写（`resolveProvider` 不改任何东西）。添加框打开期间，Esc 只关它，不中止回答。
- 添加框里填的内容都不进输入框的历史。密钥只在发出的请求里出现，CLI 不把它写进任何文件。

### 7.4 状态栏和帮助

- 状态栏的失败原因那一行，也用来显示灰色的提示（添加成功）。和用法提示一样，下次提交时清除。
- `tga cli --help` 加上 `/model` 的三种写法，并说明换模型只影响当前对话、手工改了 models.json 以后用一次 `/model` 才生效。

## 8. 边界与已接受的风险

| 项 | 说明 |
|---|---|
| 手工改了 models.json | 用一次 `/model` 才生效，在那之前后端用的还是旧配置 |
| 启动时文件写错 | 拒绝启动。运行中改坏了又没改好，下次重启就起不来；不过改坏以后用一次 `/model` 就能看到问题 |
| 重写 models.json | `/model add` 写入时统一按两格缩进排版，手工排版不保留。文件里只允许规定的那些字段，所以内容不会丢 |
| 同时改文件 | 两个 CLI 同时添加时排队处理；手工编辑和 `/model add` 同时进行时，后写的覆盖先写的 |
| 认不出的内置厂商 | 地址对应多个内置厂商（阿里云的两个 token-plan）时要手工编辑；没有固定地址的内置厂商（opencode、Azure、Bedrock 等）按地址认不出来，会当成自定义厂商 |
| 自定义厂商的名字 | 就是地址的主机名。同一个地址手工起过别的名字时，再用 `/model add` 会多出一个厂商 |
| 给自定义厂商换密钥 | 也要填至少一个模型 ID，填已有的就行，不会重复 |
| 自定义模型的参数 | 上下文长度等用默认值，要改就手工编辑 |
| 内置厂商的新模型 | 内置厂商只能写密钥，模型只有 pi-ai 1.5.0 目录里的那些；目录里没有的新模型，要在 models.json 里另起一个厂商名，按自定义厂商手工写 |
| 密钥 | 不验证，写错了下次回答时失败，状态栏显示原因；输入时明文显示，注意屏幕共享 |
| 密钥经过连接 | 现在是本机连接，不出这台电脑；上云后靠 HTTPS（wss）加密（DECISIONS 2026-12-05） |
| 换模型时正在回答 | 正在进行的那次请求用旧模型答完，之后用新模型 |
| 模型列表 | 不搜索；模型多的内置厂商（OpenRouter 有 388 个）只能翻页，可以用 `/model 厂商/模型` 直接切换 |
| 接口格式 | 自定义厂商只支持 openai-completions |
| 删除 | 删除厂商和模型要手工编辑；删掉正在用的模型后，那个对话下一次回答失败（SPEC 3.5） |

## 9. 测试方法

沿用 A-1、A-2 的做法（见 ARCHITECTURE.md 的测试一节），另外：

- 后端：
  - 重新读取和添加用真的 models.json：在临时数据目录里写好文件再启动后端。厂商用虚构的地址和密钥（如 `https://proxy.example.com/v1`、`test-key-1`），这些测试不请求模型。
  - 换模型以后的回答用假模型测：后端启动时直接传入假模型 faux-1、faux-2（测试用，不读也不写 models.json；列出和切换照常，添加回 `unavailable`），换成 faux-2 后发消息，检查回答记的模型；正在回答时换，正在进行的回答仍是 faux-1。
  - 写入：检查写出的内容、厂商的顺序和排版，目录里没有留下临时文件。
  - 密钥：添加成功和各种失败时，收集后端日志和回应，检查都不含密钥。
- 命令解析：纯函数的单元测试，覆盖 7.1 的各种写法。
- 界面：用假终端测模型列表、直接切换、添加框的三步和 Esc、灰色提示，以及密钥不进输入框的历史（按 ↑ 翻不出来）。

## 10. 分步计划

每一步完成后都按 AGENTS.md 的收工规则自查，并在本地提交。

| 步 | 内容 | 验证 | 这一步完成的标准 |
|---|---|---|---|
| 1 | 后端：重新读取，`models`、`setModel`；Harness 改用函数取模型 | 第 1、2、5、7 条的后端部分（测试客户端） | 用测试客户端能列出模型、换模型；改了文件重新读取后生效，写错时保留旧配置 |
| 2 | 后端：`resolveProvider`、`addProvider` | 第 3、4、6、7 条的后端部分 | 用测试客户端能添加内置厂商和自定义厂商 |
| 3 | CLI：命令解析，`/model` 的列表和直接切换，命令菜单和帮助 | 第 1、2、5 条（假终端） | 假终端里能列出模型、切换模型 |
| 4 | CLI：`/model add` 的添加框，灰色提示 | 第 3、4、6 条（假终端） | 假终端里能添加厂商 |
| 5 | 收尾 | 第 8 条（开发者手动）、第 9 条；对整个阶段的改动做一次改错检查（故意改错，看测试能不能发现）；更新 SPEC、ARCHITECTURE、STATUS；本文和本机的 `phase-a-3.html` 移到 `docs/phases/done/` | 第 11 节全部满足 |

## 11. 完成标准

自动测试：

1. `/model` 打开模型列表，列出 models.json 里所有厂商的模型，当前模型标出来并预先选中；回车切换，Esc 关闭。
2. `/model 厂商/模型` 直接切换，没有这个模型时提示。换模型只改当前对话，之后 `/new` 的对话沿用换过的模型；换了以后的回答用新模型，换的时候正在进行的回答用旧模型答完。
3. `/model add` 依次填接口地址、密钥、模型 ID，内置厂商没有模型 ID 这一项；Esc 随时取消，什么都不写。
4. 地址对应厂商：内置厂商只写密钥；对应多个内置厂商时提示手工编辑；其他按自定义厂商写。厂商已经有了时换密钥，自定义厂商还更新地址、加上新模型。写入后马上能用。
5. 手工改了 models.json，用一次 `/model` 就生效；写错时继续用旧配置，列表上方列出问题，`/model add` 不写入。
6. 密钥不出现在后端日志、回应、报错和输入框的历史里。
7. 后端的四种新请求按第 6 节校验，出错时回对应的错误码。

手动验证（开发者用真实模型）：

8. 在真实终端里：
   - 用真的 DeepSeek 密钥 `/model add`（地址 `https://api.deepseek.com`），在 DeepSeek 的两个模型之间切换，都能正常回答；
   - 手工改 models.json（比如加一个模型），用 `/model` 看到改动生效；
   - 故意把文件写错，对话照常回答，`/model` 列表上方显示问题；改回来后问题消失。

质量检查：

9. `npm run check`、`npm run lint`、`npm test` 都通过。
