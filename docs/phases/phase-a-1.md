# 阶段 A-1：最小闭环

状态：实施中，进度见 [STATUS.md](../STATUS.md)。本文的问题已和开发者讨论完（2026-12-05），是 A-1 的开发依据。A-1 完成后，本文按 AGENTS.md 归档到 `docs/phases/done/`，此后以 `docs/SPEC.md` 和 `docs/ARCHITECTURE.md` 为准。

## 1. 目标

做完后，开发者能在 CLI 里和一个模型连续对话。CLI 断线重连、后端重启（包括崩溃）后，对话内容不丢，没答完的回答会接着答完。

A-1 只打通"后端常驻 → 协议 → CLI"这条链路，A-2 到 A-6 都在它上面加功能。所以功能只做最小集合，但协议和模块边界要按长期使用来做。

## 2. 范围

| 包含 | 不包含（所在小阶段） |
|---|---|
| 后端 `tga serve`：单实例锁、令牌、读取 models.json、pi-durable、WebSocket 网关 | 多个对话，`/new` `/list` `/switch`（A-2） |
| 协议：5 种请求、3 种推送、统一的回应和错误码 | `/model`、models.json 热加载（A-3） |
| CLI `tga cli`：连接与同步、pi-tui 界面 | 读写文件、bash 等工具（A-4） |
| 连续对话、自动压缩、忙时排队并在回答完后接着答、Esc 中止 | 网页搜索和抓取（A-5） |
| 断线重连、消息去重、后端重启后接着做 | 用户画像和系统提示（A-6） |

两个前提：

1. 没有任何工具。Harness 不装扩展，模型只能对话。
2. 只有一个对话，就是 pi-durable 的根对话（编号 1）。

## 3. 依据

- DECISIONS.md：2026-12-03 的"技术路线""分阶段实现""模型配置"，2026-12-05 的"云端架构与传输""开发语言、工具链和包名"。
- AGENTS.md 的架构约束。
- pi-durable 1.5.0 的 README：Quick Start、Persist and Resume、Busy Conversations、Abort and Subagents，以及讲 watch 和 `ConversationTranscript` 的两段。本机的 `pi/` 目录（不在仓库里）停在 v1.5.0，可以直接查源码和类型。下文提到的 pi-durable、pi-ai、chord 接口都已在 1.5.0 源码中核对过；pi-tui 不在本机克隆里，用到的组件名来自它在 npm 上的 1.5.0 包。实现时仍以类型定义为准。

## 4. 模块与文件

```
仓库根目录（包名 tgagent）
├─ package.json        private；type: module；bin: { "tga": "src/main.ts" }；engines: node >= 24；
│                      脚本 check（tsc）、lint（biome check）、test（vitest run）；ws 的 overrides 见下文
├─ package-lock.json
├─ .npmrc              save-exact=true：安装依赖时自动写精确版本
├─ .gitattributes      文本文件统一用 LF（本机 git 检出时会转成 CRLF，biome 要求 LF）
├─ tsconfig.json       选项照 pi 的 tsconfig.base.json，加 noEmit，只检查 src/、test/ 和 vitest.config.ts
├─ biome.json          规则和格式照 pi；用 "!!pi" 跳过 pi/，否则会扫到 pi/biome.json 而报错
├─ vitest.config.ts    只跑 test/ 下的测试；测试进程关掉 node:sqlite 的实验性警告
├─ .gitignore          *.html、node_modules/
├─ src/
│  ├─ main.ts          tga 入口：serve → server/serve.ts；cli → cli/cli.ts（按需加载，tga --help 不加载后端依赖）；
│  │                   没有子命令或 --help 显示帮助；不认识的子命令显示帮助，退出码 1
│  ├─ protocol/
│  │  └─ messages.ts   各种消息的定义（pi-schema）、错误码和单条消息的上限
│  ├─ server/
│  │  ├─ serve.ts      tga serve：解析参数，按顺序启动，收到退出信号时关闭
│  │  ├─ startup-error.ts  预料之中的启动失败（StartupError）：只打印说明，不打印调用栈
│  │  ├─ data-dir.ts   数据目录、单实例锁、令牌
│  │  ├─ models.ts     读取并校验 models.json，构建 pi-ai 的 Models，算出默认模型
│  │  ├─ harness.ts    打开 SQLite 存储和 Harness，确保根对话存在
│  │  ├─ gateway.ts    WebSocket：握手检查、心跳、连接状态、分发、推送
│  │  └─ handlers.ts   watch / unwatch / submit / abort / entries 的处理函数
│  └─ cli/
│     ├─ cli.ts        tga cli：读配置，启动界面和连接
│     ├─ config.ts     读写 cli/config.json，从本机复制令牌
│     ├─ connection.ts 连接与同步：请求配对、心跳超时、重连、重发、本地视图、补缺口（不依赖 pi-tui）
│     └─ ui/
│        ├─ app.ts     pi-tui 界面：各区域、状态栏、输入框、按键
│        └─ render.ts  把条目和状态对应成显示组件
└─ test/
   ├─ *.test.ts
   └─ fixtures/        测试用的假模型、后端启动脚本、测试客户端等
```

依赖方向：

- `protocol/` 只描述消息，不依赖 `server/` 和 `cli/`。运行时只依赖 pi-schema；pi-durable、chord 的类型用 `import type` 引入。
- `server/` 和 `cli/` 互不依赖，只通过 `protocol/` 共享消息定义。
- `cli/connection.ts` 不依赖 pi-tui，`cli/ui/` 只通过 connection 提供的接口拿数据、发请求。出现第二个客户端时，再考虑把 connection 挪到共用位置。
- tsc、biome、vitest 只检查 `src/` 和 `test/`，不碰 `pi/`。

依赖（全部写精确版本）：

| 包 | 版本 | 用途 |
|---|---|---|
| `@earendil-works/pi-durable` | 1.5.0 | 对话引擎、SQLite 存储、`ConversationTranscript` |
| `@earendil-works/pi-ai` | 1.5.0 | 模型厂商和凭据存储；测试用其中的假模型 `fauxProvider` |
| `@earendil-works/chord` | 1.5.0 | `BACKGROUND_CONTEXT`、`applyImmutable` |
| `@earendil-works/pi-schema` | 1.5.0 | 协议消息的定义和校验 |
| `@earendil-works/pi-tui` | 1.5.0 | CLI 界面 |
| `ws` | 8.23.1 | WebSocket 服务端和客户端 |

开发用：`typescript` 7.0.2、`vitest` 4.1.12、`@biomejs/biome` 2.3.5（后两个与 pi 1.5.0 仓库一致），`@types/node` 24.19.4、`@types/ws` 8.18.2。

ws 的版本：chord 1.5.0 把 ws 8.21.0 声明为可选的同伴依赖，而 8.21.0 有漏洞 GHSA-37g9-w4hg-h9qr（对端不停发 ping 可以耗尽内存，8.23.x 已修复）。所以 `package.json` 用 `"overrides": { "ws": "$ws" }`，让整棵依赖树统一用 8.23.1。pi-durable 不用 ws，chord 只在 TGA 不用的 next-node HTTP 模块里用它。

## 5. 数据目录

```
~/.tgagent/
├─ server/                后端的数据（上云后只在服务器上）
│  ├─ tga.db              所有对话（pi-durable 的 SQLite 存储）
│  ├─ tga.db-wal、-shm    SQLite 自动生成的辅助文件
│  ├─ server.lock         单实例锁
│  ├─ models.json         模型和密钥（A-1 由开发者手写）
│  └─ token               访问令牌
└─ cli/                   CLI 的数据（上云后在开发者的电脑上）
   └─ config.json         { "server": "ws://127.0.0.1:7420", "token": "…", "currentConversation": 1 }
```

- Windows 上是 `C:\Users\<用户名>\.tgagent\`。`tga serve --data <目录>` 只替换 `server/` 这一层；CLI 固定用 `~/.tgagent/cli/`。
- A-1 不建 `workspace/`，从 A-2 开始才有。
- 不写日志文件，日志直接打印到后端的终端。
- `token` 和 `config.json` 用 0o600 权限写入（Windows 上不起作用，上云后在 Linux 上生效）。
- 迁移或重置：先停后端，再复制或删除整个 `server/`。后端运行时不要单独复制 `tga.db`。
- 数据目录必须在本地磁盘上，网络盘上的文件锁不可靠。

## 6. 后端（tga serve）

### 6.1 命令

`tga serve [--data <目录>] [--port <端口>]`：数据目录默认 `~/.tgagent/server`，端口默认 7420，只监听 127.0.0.1。

- 参数用 Node 自带的 `util.parseArgs` 解析。不认识的选项、多余的参数、端口不是 0 到 65535 的整数时，打印原因和用法，退出码 1；`--help` 打印用法，退出码 0。相对路径的数据目录按当前目录转成绝对路径。
- 启动成功后打印"已启动"、数据目录、地址（`ws://127.0.0.1:<端口>`）和根对话的模型（`厂商/模型`）。
- 启动失败时，`StartupError`（数据目录被占用、models.json 有问题、端口被占用）只打印说明，其他异常打印调用栈，退出码都是 1。

`serve.ts` 导出一个启动函数 `startServer({ dataDir, port, models?, log? })`，`tga serve` 和测试都用它。测试可以通过 `models` 直接传入假模型和默认模型，跳过 models.json；`port` 传 0 时由系统分配；`log` 用来写 6.9 的日志，`tga serve` 打印到终端，测试不传就不写。函数返回实际端口、关闭方法和 `failed`：关闭方法按 6.8 关闭，可以重复调用；`failed` 在存储出错时完成（6.8）。

### 6.2 启动顺序

1. 确定数据目录，不存在就创建。
2. 加单实例锁（6.3）。失败时打印"另一个后端正在使用这个数据目录：<路径>"，退出码非 0。
3. 准备令牌（6.4）。
4. 读取并校验 models.json，构建 pi-ai 的 `Models`（6.5）。文件不存在或不合法时，打印文件路径、具体问题和正确格式的例子，退出码非 0。
5. `openNodeSqliteStorage(<数据目录>/tga.db)`（`@earendil-works/pi-durable/storage/sqlite/node`）打开存储；`Harness.open(storage, { models, registry: createRegistry(), onReport }, BACKGROUND_CONTEXT)` 打开 Harness（`onReport` 接收 pi-durable 的后台报告，见 6.8、6.9）；然后调用 `harness.resume()`，上次没做完的工作（比如没答完的回答）从这里接着做。
6. 确保根对话存在（6.6）。
7. 在 127.0.0.1:<端口> 开始监听（6.7），打印"已启动"、数据目录、端口和根对话的模型。

任何一步失败，都先释放已经拿到的资源（Harness、锁）再退出。

### 6.3 单实例锁

- 用 `node:sqlite` 打开 `<数据目录>/server.lock`，执行 `PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;`，一直持有到进程退出。另一个进程再加锁会报 `database is locked`。
- 进程被强行结束时，操作系统立即释放这个锁。2026-12-05 在本机实验过：A 持有锁时 B 加锁失败；杀掉 A 后，C 立即加锁成功。
- 锁按数据目录加，换一个数据目录就可以再起一个后端，测试就靠这一点并行。
- 加锁的连接由 `data-dir.ts` 一直持有到释放。node:sqlite 的连接被垃圾回收时会自动关闭，锁随之丢失（2026-12-05 实测），所以不能只靠调用方保留着关闭方法。
- 加锁失败（SQLite 返回 SQLITE_BUSY）时报 `StartupError`；其他错误照原样抛出。
- Node 24 加载 `node:sqlite` 时会打印实验性功能警告，通过 `tga` 命令启动时不应出现这条警告。`src/main.ts` 第一行写成 `#!/usr/bin/env -S node --disable-warning=ExperimentalWarning`。2026-12-05 实测：`npm link` 在 Windows 上生成的 tga.cmd、tga.ps1 和 sh 包装都带上了这个参数，加上后警告不再出现。直接用 `node src/main.ts` 运行时不经过这一行，会看到这条警告，不影响结果；测试在子进程里启动后端时，同样加上这个参数，vitest 的测试进程通过 `vitest.config.ts` 的 `execArgv` 加上。

### 6.4 令牌

- `<数据目录>/token` 不存在或去掉空白后为空时，生成 32 字节随机数（`crypto.randomBytes(32).toString("base64url")`）写入。文件内容就是令牌，读取时去掉首尾空白。
- 握手时按顺序检查：
  1. 请求头带 `Origin`（说明是浏览器里的网页发起的）→ 回 403，关闭。
  2. 没有 `Authorization: Bearer <令牌>`，或令牌不对 → 回 401，关闭。
  3. 通过 → 升级为 WebSocket。
- 比较令牌用 `crypto.timingSafeEqual`，长度不同直接判为不对。
- 令牌和密钥永远不写进日志和错误信息。
- 更换令牌：删掉 `token`，重启后端。

### 6.5 models.json

格式沿用 pi 官方的 models.json。A-1 只支持下面这些字段，出现其他字段就拒绝启动，并列出支持的字段：

```json
{
  "providers": {
    "deepseek": { "apiKey": "sk-..." },
    "my-proxy": {
      "baseUrl": "https://proxy.example.com/v1",
      "apiKey": "...",
      "api": "openai-completions",
      "models": [{ "id": "model-a", "contextWindow": 128000 }]
    }
  }
}
```

- `providers` 至少有一个厂商，键就是厂商 ID。
- 厂商 ID 是 pi-ai 1.5.0 的内置厂商时，只能写 `apiKey`。
- 其他厂商：`baseUrl`、`apiKey`、`models` 必填；`api` 可省略，默认 `openai-completions`。A-1 只支持 `openai-completions`，其他值拒绝启动。
- `models` 的每一项：`id` 必填；`name`、`reasoning`、`input`（`text`、`image`）、`contextWindow`、`maxTokens` 可选，默认依次为同 `id`、`false`、`["text"]`、128000、16384，费用记为 0。这些默认值已对照 pi-coding-agent 1.5.0 的 `docs/models-configuration.md` 和 `dist/core/provider-composer.js` 核对一致。`contextWindow`、`maxTokens` 必须是正整数（pi 官方允许任意正数，token 数只会是整数）。
- `apiKey` 必须是非空字符串，按字面使用。不读环境变量，也不支持 pi 官方的"环境变量名"和"!命令"写法。
- 构建 `Models`：
  - 所有密钥放进 pi-ai 的 `InMemoryCredentialStore`，按厂商 ID 存为 `{ type: "api_key", key }`，再用 `createModels({ credentials })` 创建。存了凭据的厂商不会再去读环境变量。
  - 内置厂商：从 `builtinProviders()`（`@earendil-works/pi-ai/providers/all`）里取出对应的厂商注册。
  - 其他厂商：用 `createProvider()` 注册，接口实现用 `openAICompletionsApi()`（`@earendil-works/pi-ai/api/openai-completions.lazy`）；认证用 `envApiKeyAuth`，环境变量列表留空，这样只从凭据存储取密钥。
  - 只注册 models.json 里出现的厂商。
- 默认模型（只在第一次创建根对话时用）：按文件顺序取第一个厂商。其他厂商取它 `models` 的第一项；内置厂商取 pi-ai 内置目录里这个厂商的第一个对话模型（`models.getModels(厂商ID)[0]`，DeepSeek 目前是 `deepseek-flash`）。排在第一个的内置厂商在目录里没有对话模型时（比如 radius），拒绝启动。
- 报错（`StartupError`）：
  - 第一行是"models.json 有问题：<文件路径>"；
  - 然后每个问题一行，写成"字段位置：原因"，例如"/providers/deepseek/baseUrl：内置厂商只能写 apiKey"，所有厂商的问题一次报出；
  - 最后附上支持的字段和正确格式的例子。
  - 和 7.5 一样只说位置和原因，不带字段的值。JSON 语法错误只给行号和列号，不带 `JSON.parse` 的原文，因为原文可能带着出错位置附近的密钥。
- 开头带 BOM 的文件也接受（Windows 上有些编辑器会这样保存 UTF-8）。
- A-1 只在启动时读一次 models.json，改了要重启后端才生效（热加载在 A-3）。
- 需要额外设置的内置厂商（Azure、Bedrock、Vertex 等）A-1 不支持；不做各厂商的兼容性测试。

### 6.6 Harness 与根对话

- 每次启动都调用 `harness.root(ctx, { agent: { model: { provider, modelId } } })`，传入默认模型。根对话已存在时，pi-durable 直接返回它，忽略这些参数（源码中创建根对话前会先检查，已存在就直接返回），所以只有第一次创建时才用到默认模型。
- 根对话建好后自己记着用哪个模型，A-1 改不了（`/model` 在 A-3）。如果之后从 models.json 删掉了这个模型或它的厂商，下一次回答会失败，失败原因显示在 CLI 的状态栏，后端照常运行。
- 设置（重试、压缩、进度提交间隔等）全部用 pi-durable 的默认值。不设系统提示，系统提示到 A-6 做用户画像时再加。

### 6.7 网关

**监听**：`http.createServer()` 加上 `ws` 的 `WebSocketServer({ noServer: true, maxPayload: 1 MiB })`。在 HTTP 的 `upgrade` 事件里做 6.4 的检查，通过后调用 `handleUpgrade`；被拒时回只有状态行的 HTTP 响应并关闭连接，正在关闭时回 503。普通 HTTP 请求一律回 426。客户端发来的单条消息超过 1 MiB 时，`ws` 会断开这个连接（关闭码 1009）；CLI 发送前按同一个上限检查（8.3）。端口被占用时报 `StartupError`（"端口 N 已被占用"）。

**每个连接记住**：是否还活着（心跳用）；开着哪些 watch（按对话编号）。

**心跳**：每 30 秒检查一遍所有连接。上一轮的 ping 没有收到 pong，就 `terminate()`；否则标记为"未回应"，再发一次 ping。`ws` 客户端收到 ping 会自动回 pong。

**收到消息**：用 `protocol/` 的 `parseRequest()` 解析并校验 → 交给 `handlers.ts` 对应的函数 → 回 `result`。不是 JSON、拿不到 `id`、`type` 不认识、字段不对，都回 `bad_request`；拿不到 `id` 时，回应里的 `id` 为 `null`。一条坏消息不影响这个连接上的其他请求。

**推送**：格式见 7.4。watch 的监听函数要等这次推送交给网络（`ws.send` 的回调）之后才返回。在这期间，pi-durable 会把新的变化合并起来，积压超过 1 万个操作就改成一次整体替换。所以客户端很慢时，后端也不会无限堆积。

**连接断开**：停掉这个连接的所有 watch。

**处理函数**（`ctx` 用 `BACKGROUND_CONTEXT`）：

| 请求 | 做什么 |
|---|---|
| `watch` | 用 `harness.conversation(编号, ctx)` 找对话，找不到回 `not_found`；这个连接已经在看这个对话，回 `already_watching`（同时到达的两个 watch 也要正确处理：在第一次 await 之前就占好位置）。调用 `conversation.watch(ctx, from 有值 ? { from } : undefined)`，回 `result`（值为 `null`），推送 `watch.value`（`handle.value`），之后每次 `kind === "value"` 的调用推送一条 `watch.ops`（`call.ops`）。实现上拿到 handle 就记下 `handle.value` 并 `start()`，监听函数等 `watch.value` 发出后才推送，消息顺序不变。`kind === "failed"` 的调用（pi-durable 暂时算不出视图，watch 还开着，下一批变化会整体替换视图）不推送，只记日志。`handle.closed` 结束时，从连接里移除这个 watch；连接还在，就推送 `watch.end`（`reason` 为 WatchEnd 的 `kind`）。 |
| `unwatch` | 没在看，回 `not_watching`；否则先从连接里移除这个 watch（收到回应后可以马上重新 watch），再 `await handle.stop()`，回 `result`（值为 `null`）。`watch.end` 由上面的结束处理推送。 |
| `submit` | 找对话；调用 `conversation.submit({ type: "input", content: text, requestId, whenBusy }, ctx)`，`whenBusy` 省略时用 `"steer"`；回 `{ submissionId }`。这只表示消息已经存下，不表示已经回答。同一对话里 `requestId` 相同的提交，pi-durable 返回已有的那一个，不会存两次。 |
| `abort` | 找对话；`await conversation.abort(ctx)`，回 `result`（值为 `null`）。pi-durable 会撤回排队的输入，中止当前的工作，等对话变成空闲才返回；对话本来就空闲时直接成功。 |
| `entries` | 找对话；调用 `conversation.entries(query, limit, cursor, ctx)`，回 `{ items, next }`。`cursor` 不是上一页给出的值时，pi-durable 报 `StorageRequestError`，回 `bad_request`（"/cursor：不是上一页给出的值"）。 |

**错误**：异常按 7.5 转成错误码；后端正在关闭时出的错回 `unavailable`；不认识的错误回 `internal`，详情只打印到后端日志。

### 6.8 关闭

收到 Ctrl+C（SIGINT）或 SIGTERM 时：

1. 停止接受新连接；之后收到的请求回 `unavailable`。
2. `harness.close(ctx)`：所有 watch 以 `ended` 结束，并推送 `watch.end`。正在进行的模型请求被停下；正常关闭不算崩溃，下次启动时会重新发送这个请求。
3. 等正在处理的请求回完、`watch.end` 推送完，关闭所有连接（关闭码 1001），释放单实例锁，退出码 0。这一步最多等 5 秒：客户端不读数据时（比如那台电脑睡眠了），发给它的推送一直交不出去，到时强行断开剩下的所有连接。

关闭过程中再按一次 Ctrl+C，立即退出，退出码 1。关闭开始和完成时各打印一行日志（"正在关闭""已关闭"）。

存储出错时（pi-durable 报告 `storage_failed`，比如磁盘满），Session 已经自己关闭，之后所有调用都会失败。这时打印一行说明，照上面的步骤断开连接、释放锁，退出码 1；由开发者（上云后由 systemd）重新启动，pi-durable 从已提交的状态恢复。关闭期间收到的请求照常回 `unavailable`，CLI 留着这条消息，重连后重发。

### 6.9 日志

只打印：启动信息（数据目录、端口、根对话的模型）、连接建立和断开（用连接序号区分）、错误，以及 pi-durable 的后台报告（`onReport`：任务出错、存储出错等，写种类、相关的任务和对话、错误）。永远不打印令牌、密钥和对话内容。启动信息之后的每行日志前面加上本地时间，例如 `[23:49:27] 连接 #1 已建立`。

## 7. 协议

### 7.1 总则

- 传输：一条 WebSocket 连接，每条消息是一个 JSON 文本帧。单条消息最多 1 MiB，按 UTF-8 字节算（`protocol/` 的 `MAX_MESSAGE_BYTES`）。
- 三类消息：
  - 请求：CLI → 后端，带 `id`；
  - 回应：后端 → CLI，`type` 为 `result`，用 `id` 和请求配对；
  - 推送：后端 → CLI，不对应任何请求。
- 后端不记"当前对话"，每个请求自己带 `conversationId`。
- 定义写在 `src/protocol/messages.ts`，两端共用：
  - 请求用 pi-schema 描述，用 `Static` 导出类型。后端用 `parseRequest()` 解析并校验收到的每一帧。
  - 回应和推送只用 TypeScript 类型描述，不在运行时校验。它们的内容是 pi-durable 自己的类型（对话视图、条目、chord 的增量操作），用 `import type` 引入。CLI 只按 `type` 分发后端发来的消息（两端出自同一份代码）。
- A-1 不做版本协商，不压缩增量（不用 chord 的线路编码）。

### 7.2 请求

```ts
type Request =
  | { type: "watch"; id: string; conversationId: number; from?: number }
  | { type: "unwatch"; id: string; conversationId: number }
  | {
      type: "submit";
      id: string;
      conversationId: number;
      requestId: string;
      text: string;
      whenBusy?: "steer" | "followUp";
    }
  | { type: "abort"; id: string; conversationId: number }
  | {
      type: "entries";
      id: string;
      conversationId: number;
      query: { minEntryId?: number; maxEntryId?: number; order?: "ascending" | "descending" };
      limit: number;
      cursor?: Record<string, unknown>;
    };
```

- `id`：非空字符串，同一连接内不重复。CLI 用递增的数字转成字符串。
- `conversationId`、`from`、`minEntryId`、`maxEntryId`：正整数。`from` 是条目编号，表示从这一条开始看；重连时取 `transcript.resume` 给出的值。
- `requestId`：非空字符串，CLI 用 `crypto.randomUUID()` 生成；重发同一条消息时不变。
- `text`：非空字符串。
- `limit`：1 到 200 的整数。`order` 默认 `descending`。`cursor` 原样传回上一页回应里的 `next`。

### 7.3 回应

```ts
type Result =
  | { type: "result"; id: string | null; ok: true; value: unknown }
  | { type: "result"; id: string | null; ok: false; error: { code: ErrorCode; message: string } };
```

成功时的 `value`：`watch`、`unwatch`、`abort` 为 `null`；`submit` 为 `{ submissionId: number }`；`entries` 为 `{ items: EntryRecord[]; next?: Cursor }`。

### 7.4 推送

```ts
type Push =
  | { type: "watch.value"; conversationId: number; value: ConversationView }
  | { type: "watch.ops"; conversationId: number; ops: Op[] }
  | {
      type: "watch.end";
      conversationId: number;
      reason: "stopped" | "aborted" | "ended" | "listener_error" | "failed";
    };
```

- `watch.value`：watch 成功后推送一次，内容是 pi-durable 的对话视图，包括三部分：
  - 最近的条目窗口 `entries`：起初是最近 50 条，超过 100 条时裁回 50 条；
  - 窗口前一条的编号 `before`；
  - 状态文档 `docs`：`pi.live`、`pi.inbox`、`pi.usage`、`pi.agent`、`pi.provider`。
- `watch.ops`：chord 的增量操作，CLI 用 `applyImmutable(view, ops)` 更新本地视图。积压过多时，pi-durable 会改发一条整体替换 `[["r", view]]`，CLI 同样当增量处理。
- `watch.end`：这个 watch 结束了，`reason` 来自 pi-durable 的 WatchEnd。

### 7.5 错误码

| 错误码 | 含义 |
|---|---|
| `bad_request` | 不是 JSON、拿不到 `id`、`type` 不认识、字段不对 |
| `not_found` | 没有这个对话 |
| `already_watching` | 这个连接已经在看这个对话 |
| `not_watching` | 这个连接没在看这个对话 |
| `unavailable` | 后端正在关闭 |
| `internal` | 其他错误，详情只写后端日志 |

`message` 是给人看的中文说明，不含令牌、密钥和对话内容。校验失败时写成"字段位置：原因"，例如"/text：缺少这个字段"，几处错误用"；"隔开，只说位置和原因，不带字段的值。

### 7.6 顺序与边界

- 同一连接上的消息按发送顺序到达。
- `watch` 的顺序固定：先 `result`，再 `watch.value`，之后才有 `watch.ops`。
- `submit` 的 `result`，和"这条消息出现在视图里"的那次 `watch.ops`，谁先到都有可能，CLI 两种顺序都要能处理。
- 断线期间的推送不保存、不补发。重连后重新 watch，拿到当前状态，漏掉的条目用 `entries` 补齐。

## 8. CLI（tga cli）

### 8.1 启动

1. 读 `~/.tgagent/cli/config.json`。不存在就用默认值创建：`{ "server": "ws://127.0.0.1:7420", "currentConversation": 1 }`。
2. 配置里没有 `token` 时，从本机的 `~/.tgagent/server/token` 复制进配置。那个文件也不存在（或去掉空白后为空）时，提示"先在这台电脑上启动一次 tga serve"并退出。
3. 不在终端里运行（标准输入或输出不是终端）时，提示"tga cli 需要在终端里运行"并退出。
4. 启动 pi-tui 界面，状态栏显示"连接中"。
5. 连接后端（8.2），watch `currentConversation`，显示最近的消息，等待输入。

读配置出错时只打印说明，不打印调用栈，退出码 1；`tga cli --help` 显示用法和按键。

config.json（`cli/config.ts`）：
- 字段：`server`（以 `ws://` 或 `wss://` 开头，能解析成地址，不带 `#`）、`token`（可省略，省略时按第 2 条复制）、`currentConversation`（正整数）。出现其他字段就报错。
- 写错时给出文件路径、具体问题（"字段位置：原因"）和正确格式，不带字段的值；JSON 语法错误只给行号和列号。开头带 BOM 的文件也接受。用 0o600 权限写入。
- `server/` 和 `cli/` 互不依赖，后端令牌文件的路径由 `tga cli` 自己算出（`~/.tgagent/server/token`）。读取函数的目录作为参数传入，测试用临时目录。

### 8.2 连接与同步（connection.ts，和界面无关）

- **握手**：请求头带 `Authorization: Bearer <令牌>`，不带 `Origin`。
  - 被拒（401 或 403）：停止重试，提示"令牌被拒绝：删掉 cli/config.json 里的 token，再重新打开 tga cli"。
  - 连不上（比如后端没启动）：按重连规则重试。
- **请求和回应配对**：每个请求一个 `id`，收到同一 `id` 的 `result` 才算结束。连接断开时，还没收到回应的请求一律按"连接断开"失败。
- **断线判断**：超过约 45 秒没收到 ping，或者连接被关闭。从发起连接就开始计时，握手卡住也算断线。
- **重连**：间隔依次为 1、2、4、8、16、30 秒，之后一直是 30 秒；订阅成功后重置为 1 秒。
- **订阅失败**（比如后端正在关闭）：显示"订阅对话失败：原因"，断开后按重连间隔重试。收到看不懂的消息（不是合法 JSON）也断开重连。
- **本地视图**：收到 `watch.value` 就保存下来；收到 `watch.ops` 就用 `applyImmutable` 更新。每次更新后交给 `ConversationTranscript.merge()`，得到要显示的列表。
- **ConversationTranscript**：构造时传入的读取函数，通过 `entries` 请求读后端。列表里的 `gap`（断线、卡顿留下的缺口）立即用 `fillGap()` 补齐，补到没有缺口为止。`earlier`（上面还有更早的历史）在 A-1 忽略，不提供往上翻看。本地还没有任何条目时，重连拿到的是最新的一段，前面的部分算 `earlier`，不算缺口。
- **重连后的顺序**：
  1. 重新握手；
  2. 发 `watch`，`from` 取 `transcript.resume`（它为 `undefined` 或 `{}` 时不带 `from`）；
  3. 收到 `watch.value` 后补缺口；
  4. 按输入顺序重发"未确认"的消息（`requestId` 不变）；
  5. 再发"等待发送"的消息。

  订阅成功就开始发送，和第 3 步的补缺口互不等待。
- **watch.end**：A-1 的 CLI 不发 `unwatch`（退出时直接断开，后端会停掉这个连接的 watch）。所以收到 `watch.end` 一律当作连接出了问题：主动断开，走重连流程。
- **关闭**：主动关闭连接时，最多等后端回应 1 秒（ws 的 `closeTimeout`），超时直接断开，退出 CLI 不会因为后端没回应而卡住。
- **中止**：已连接时发 `abort`；没连上时不发，显示"没有连上后端，无法中止"。失败时显示原因。
- **失败原因**：订阅、发送、中止失败和令牌被拒绝的原因交给界面显示；之后再有请求成功时清除。

### 8.3 消息状态

- 回车后先检查大小：文字按 JSON 转义后的 UTF-8 字节数，超过 1 MiB 减 1 KiB（给请求的其余字段留出余量）时不发送。文字按粘贴的方式放回输入框（长文字显示成 `[paste #1 …]` 标记），状态栏显示"消息太长"。否则后端会断开连接，重连后重发又被断开。
- 大小没问题时生成 `requestId`，消息进入待发列表：
  - 已连接：发出 `submit`，状态为"未确认"；
  - 未连接：状态为"等待发送"。
- 逐条发送：前一条收到回应后才发下一条，保证对话里的顺序和输入顺序一致。所以前面还有消息没收到回应时，新输入的消息先是"等待发送"。
- 收到 `ok`：从待发列表移除，之后显示视图里的正式内容。对话忙时，消息先出现在收件箱（`pi.inbox`）里，再成为正式条目。
- 收到错误：从待发列表移除，在状态栏显示原因。例外是 `unavailable`（后端正在关闭）：消息保持"未确认"，重连后重发。
- 断线："未确认"的消息保持原状，重连后重发。
- 退出 CLI：待发列表直接丢弃，不提示。

### 8.4 界面（ui/，pi-tui 1.5.0）

- 用主屏模式（pi-tui 的 `TuiMainScreen`），保留终端原有的滚动记录。启动时显示 watch 窗口里的最近消息。
- 从上到下依次是：对话内容、正在生成的回答、排队和待发的消息、状态栏、输入框，各块之间空一行。显示过的条目按编号缓存组件，只给新条目建组件；缺口和"更早的历史"不显示。
- 条目对应的显示（`render.ts`）。颜色只用终端调色板里的 16 色，跟着终端的深色或浅色主题走。

| 内容 | 显示 |
|---|---|
| `pi.user` | 用户的消息：第一行前面是彩色的"›"，换行和折行后对齐缩进；原样显示，不按 Markdown 渲染；图片显示成"[图片]" |
| `pi.assistant` | 用 Markdown 渲染回答；思考内容用灰色斜体显示在回答上方，中间空一行；`stopReason` 是 `aborted`、`error` 或 `length` 时，末尾加一句灰色说明（已中断、出错原因、被截断） |
| `pi.compaction` | 一行"已压缩较早的内容" |
| `pi.system`、`pi.reset` | 一行灰色提示："系统提示已更新""开始了新的上下文" |
| 其他种类 | 一行灰色的种类名（A-1 没有工具，正常不会出现） |
| `pi.live` 里正在生成的回答 | 和正式的回答显示方式相同，跟着更新（复用已有的 Markdown 组件，只换文字）；回答完成后，换成正式条目 |
| `pi.inbox` 里的消息 | 灰色，标"排队中"；直接写入条目的提交（`write`）不是用户消息，不显示 |
| 待发列表里的消息 | 灰色，标"等待发送" |

- 状态栏显示五项：
  - 连接状态：已连接、连接中、重连中、连接被拒绝；
  - 忙闲：`pi.live` 里有正在进行的 run 就是"回答中"；
  - 排队数：来自 `pi.inbox`，只算用户消息，没有排队时不显示；
  - 当前模型：来自 `pi.agent`；
  - 上次失败的原因：另起一行用红色显示，依次取：连接层的失败（令牌被拒，订阅、发送、中止失败，消息太长）、`pi.live` 里正在等待重试的模型请求（`generation.retry`）、`runFailure`（用户自己中止的不算）。
- 按键：回车发送（空输入不发）；Esc 发 `abort`；Ctrl+C 退出 CLI（后端不受影响，没答完的回答照常答完）。其余用 pi-tui `Editor` 的默认按键：Ctrl+J 换行（终端支持的话 Shift+回车也可以），输入框为空时 ↑↓ 翻看发过的消息。Esc 和 Ctrl+C 在交给输入框之前处理，并跳过 Kitty 键盘协议报告的按键松开，一次按键只算一次。
- 退出：先读掉还没处理的输入、恢复终端，再关闭连接（最多等 1 秒），然后直接结束进程（pi-coding-agent 也这样做），不让残留的句柄把进程挂住。
- A-1 没有斜杠命令，以 `/` 开头的输入也当普通消息发送。

## 9. 关键流程

1. **发消息到看到回答**：
   1. 回车，CLI 发 `submit`；后端提交这条消息（存进 tga.db；对话空闲时开始一次 run），回 `result`。
   2. 模型流式返回，pi-durable 最多每 100 ms 把新内容提交到 `pi.live`；后端推送 `watch.ops`，CLI 更新底部的流式区域。
   3. 回答完成，pi-durable 写入 `pi.assistant` 条目；CLI 把流式区域换成正式消息。
2. **忙时再发一条**：`submit`（`whenBusy: "steer"`）→ 消息进入 `pi.inbox`，界面显示"排队中" → 当前这段回答生成完后，模型紧接着回答它，中间对话不空闲。A-1 没有工具，回答结束是唯一的衔接点：pi-durable 在这里先结算当前 run 的输入，再用排队的消息开始下一个 run，两件事在同一次提交里完成（pi-durable 规范 `spec.md` 的 final boundary）。所以这条消息不是并入当前 run，而是开始下一个 run。
3. **中止**：Esc → `abort` → 后端撤回排队的消息、中止当前工作、等对话空闲 → `result` → 状态栏回到空闲。已生成的部分保留为一条被中断的回答。
4. **断线重连**：见 8.2。
5. **后端重启或崩溃**：
   1. 后端停下，CLI 断线后按间隔重试。
   2. 后端重新启动，`resume()` 接着做没做完的工作：
      - 崩溃：中断的模型请求算一次失败；已生成的部分保留为被中断的条目（崩溃发生在开始后约 1 秒内时，可能没有这一条），等重试间隔后重新请求模型。
      - 正常关闭：已生成的部分保留为一条被中断的回答，重启后直接重新发送这个请求（2026-12-06 第 5 步的测试中核实；原文没写被中断的回答）。
   3. CLI 重连成功，看到回答接着出来。重新生成的内容可能和中断前不同。
6. **更换令牌**：删掉 `server/token` → 重启后端 → CLI 重连时被拒 → 提示删掉 config.json 里的 token → 重新打开 CLI，自动复制新令牌。

## 10. 边界与已接受的风险

| 项 | 说明 |
|---|---|
| 只在本机 | 只监听 127.0.0.1，连接不加密（ws://）；上云时改用 wss:// |
| 令牌 | 明文存在两个文件里，只靠文件权限保护 |
| 密钥 | A-1 没有工具，模型读不到 models.json；从 A-4 开始才有这个风险（STATUS 等待决定第 3 条） |
| 平台 | 只在 Windows 上验证，Linux 上的完整验证放到上云前 |
| 断电 | SQLite 用 WAL 和 `synchronous=NORMAL`，断电可能丢失最新一两次提交 |
| 进程崩溃 | 已提交的不丢；流式输出最多丢最后约 1 秒 |
| 未发出的消息 | 只在 CLI 内存里，退出时直接丢弃 |
| 断线期间的流式输出 | 不重放，重连后直接看到当前状态 |
| 崩溃后重新生成 | 重新生成的回答可能和中断前不同 |
| 协议版本 | 不做协商，CLI 和后端必须出自同一份代码 |
| 更早的历史 | 界面不提供往上翻看 |
| 模型 | 根对话的模型建好后 A-1 改不了；models.json 只支持第 6.5 节的字段，自定义厂商只支持 `openai-completions` |

## 11. 测试方法

- vitest。每个用例用自己的临时数据目录，端口传 0。
- 模型用 pi-ai 的假模型 `fauxProvider`：可以预设回答、设定流式速度（`tokensPerSecond`）和上下文窗口（`contextWindow`），回答也可以写成函数，用来检查发给模型的上下文。
- 后端测试直接调用 `startServer()`，传入假模型；需要"强行结束进程"的用例（单实例、崩溃重启），由 `test/fixtures/` 里的脚本在子进程中启动后端。
- 协议测试用 `ws` 写测试客户端（`test/fixtures/test-client.ts`：按请求编号配对回应，用 `applyImmutable` 维护本地视图）；断线重连和后端重启的测试用 `connection.ts` 本身。
- 断线用 `test/fixtures/tcp-proxy.ts`：CLI 经这个 TCP 代理连后端，代理可以切断连接、拒绝新连接，或者丢掉一个方向的数据，用来模拟"消息到了后端、回应没传回"和"请求没到后端"；也可以暂停读取后端发来的数据，模拟客户端不读数据（6.8 的 5 秒上限）。强行结束后端用子进程（`test/fixtures/child-server.ts`），重启时传入同一端口和预设的回答。
- 压缩用 pi-durable 的默认设置触发：默认保留最近约 2 万 token，历史超过这个量才有可压缩的部分，所以把假模型的上下文窗口设成 3 万，发几条约 1 万 token 的消息。
- 后端的心跳用 vitest 的假定时器（只替换 `setInterval`）把时间快进，不为测试加配置项；不回 pong 的客户端用 `ws` 的 `autoPong: false` 模拟。
- CLI 的心跳超时和出错的情况用一个简易后端（`ws` 的 `WebSocketServer`，从不 ping，回应可以定制）；心跳配合 vitest 的假定时器（只替换 `setTimeout`、`clearTimeout`）快进时间。
- 界面用假终端（`test/fixtures/fake-terminal.ts`，实现 pi-tui 的 `Terminal` 接口）测试：按键、各区域的上下顺序，以及接上真实后端后的收发。`tga cli` 命令在子进程里运行，主目录指向临时目录，不碰开发者自己的 `~/.tgagent`。真实终端里的显示和输入法由开发者手动验证（第 11 到 14 条）。
- Windows 上 Node 给子进程发 SIGINT 等于强行结束它。测试在子进程里用 `node --import` 预先加载 `test/fixtures/emit-sigint.ts`：标准输入每收到一行 `SIGINT`，就让进程触发一次 SIGINT 事件，以此模拟按 Ctrl+C。在真实终端里按 Ctrl+C 由开发者手动验证（第 13 条）。
- 存储出错：测试进程另开一个连接拿住 tga.db 的写锁，后端提交消息时等 5 秒（pi-durable 的默认值）拿不到锁就报错。
- 测试只用虚构数据，不读开发者的 models.json 和密钥。

## 12. 分步计划

每一步完成后都按 AGENTS.md 的收工规则自查并在本地提交；一步可以拆成几个提交。

| 步 | 内容 | 验证 | 这一步完成的标准 |
|---|---|---|---|
| 1 | 项目骨架：package.json、tsconfig、biome、vitest、.gitignore 加上 `node_modules/`；`main.ts` 能显示帮助 | tsc、biome、vitest 通过（放一个检查帮助输出的测试）；在 Windows 上 `npm link` 后运行 `tga`，能看到帮助；实测 6.3 的警告开关 | 依赖装好、版本精确；`tga` 命令可用 |
| 2 | 协议：`protocol/messages.ts` 定义全部消息和错误码 | 测试：每种合法消息通过；缺字段、类型不对、多余字段、`limit` 越界都被拒绝 | 7.2 到 7.5 全部有定义和测试 |
| 3 | 后端启动：`startup-error.ts`、`data-dir.ts`、`models.ts`、`harness.ts`，`serve.ts` 的 `startServer()`（先不监听，也不接 `tga serve` 命令） | 第 1 条；第 9 条在 `startServer()` 这一层验证；models.json 解析和默认模型规则的单元测试；根对话用默认模型创建 | 6.2 的第 1 到 6 步可用 |
| 4 | 网关与处理函数：`gateway.ts`、`handlers.ts`；接上 `tga serve` 命令：`--data`（默认 `~/.tgagent/server`）、`--port`、启动信息、6.8 的关闭 | 第 2、3、4、5、8、10 条（用测试客户端代替 CLI）；第 9 条从命令行再验证一遍（只打印说明，不打印调用栈，没有密钥） | 用测试客户端能完成一次完整对话；`tga serve` 可用 |
| 5 | CLI 的连接与同步：`config.ts`、`connection.ts` | 第 6、7 条；令牌复制、重连间隔、重发顺序的测试 | 不带界面也能稳定收发和恢复 |
| 6 | CLI 界面：`ui/app.ts`、`ui/render.ts`、`cli.ts` | `render.ts` 的条目对应测试；第 11 到 14 条（开发者手动） | 开发者手动验证通过 |
| 7 | 收尾 | 第 15 条；写 `docs/SPEC.md`、`docs/ARCHITECTURE.md`；更新 STATUS；本文移到 `docs/phases/done/` 并在开头注明完成日期，本机的 `phase-a-1.html`（不进仓库）一起移过去 | 第 13 节全部满足 |

## 13. 完成标准

自动测试（vitest + 假模型）：

1. 单实例：同一个数据目录起第二个后端会失败；第一个后端被强行结束后，能立刻重新启动。
2. 令牌：没有令牌、令牌错误、带 Origin 头，三种连接都被拒绝；令牌正确时能连上。
3. 协议：格式错误的消息收到错误回应，后端不崩溃，同一连接上后面的请求照常处理。
4. 连续对话：能收到流式增量并得到完整回答；第二轮时，发给模型的上下文里包含第一轮的内容。
5. 去重：同一个 requestId 提交两次，对话里只出现一条用户消息，两次回应的 submissionId 相同。
6. 断线重连：回答过程中断开连接，重连后补齐，最终的对话内容和没断线的客户端一致。
7. 后端重启：回答过程中正常关闭或强行结束后端，重新启动后能接着回答，客户端最终拿到完整的回答。
8. 忙时与中止：回答过程中再发一条消息，它先排队，当前回答结束后紧接着得到回答，中间对话不空闲（原写"并入当前 run"，与 pi-durable 的实际行为不符，2026-12-05 改正，见第 9 节第 2 条）；中止后对话回到空闲。
9. 配置出错：models.json 不存在、不是合法 JSON、字段不对时，后端拒绝启动，并给出文件路径和正确格式；输出里没有密钥。
10. 压缩：用上下文窗口很小的假模型触发自动压缩，压缩后对话能继续进行。

手动验证（开发者用真实模型）：

11. 在 Windows Terminal 和 VS Code 终端里连续对话：中文显示、中文输入法、流式输出都正常。
12. 关掉 CLI 再打开，之前的对话还在；回答到一半时关掉 CLI，再打开后能看到完整的回答。
13. 回答到一半时在后端按 Ctrl+C，再重新启动：CLI 自动重连，回答接着出来。
14. 回答到一半时按 Esc，回答会停下。

质量检查：

15. tsc、biome 和全部测试都通过。
