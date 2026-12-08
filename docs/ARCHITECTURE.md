# 架构说明

本文写代码怎么组织：各模块和文件管什么、依赖方向、要一直保持的约束、依赖包和工具链、测试方法。产品行为见 [SPEC.md](./SPEC.md)，取舍的理由见 [DECISIONS.md](./DECISIONS.md)。文件的职责有变化时，同步改本文。

## 1. 总览

```
tga cli（开发者的终端）
  cli/ui           pi-tui 界面：显示对话，读按键，斜杠命令，对话列表、模型列表和添加框
      ↑ 状态     ↓ 发送、中止、新建、列出、切换，列出模型、换模型、添加厂商
  cli/connection   连接与同步：请求配对、心跳、重连、重发、补缺口、切换对话
      ⇅ 一条 WebSocket，消息格式定义在 protocol/
tga serve（后端进程，只监听 127.0.0.1）
  server/gateway   握手检查、心跳、连接、分发请求、推送
      ↓ 请求     ↑ watch 的视图和增量
  server/handlers  对话：watch / unwatch / submit / abort / entries / create / list
                   模型：models / setModel / resolveProvider / addProvider
      ↓                           ↓ 重新读取、添加厂商
  pi-durable 的 Harness  ←取模型─  server/model-config ⇄ models.json
      │  装着 pi 的 CodingTools（读、写、编辑、bash）
      │  和 server/extension（系统提示片段、时间标记、改装写编辑 bash）
      ├─ 每次准备请求、调用工具时建执行环境 → server/execution-env → workspace/<编号>/、Git Bash
      ↓
  tga.db（SQLite，所有对话）
```

- 内核是 pi-durable 1.5.0：对话、条目、run、排队、中止、自动压缩、工具调用、重启后接着做，都由它完成。TGA 只做外围：进程和数据目录、模型配置、网络、界面，以及工具的执行环境、系统提示和时间标记。
- 工具用 pi 自带的 CodingTools。TGA 自己的扩展 `tga` 用 `wrapTool` 改装其中三个，不自己实现工具；执行环境由 `server/execution-env` 按对话建，上云后只替换执行环境。
- 同步用 pi-durable 为远程客户端设计的 watch：后端把对话视图（最近的条目窗口和状态文档）和之后的增量原样转发；CLI 用 chord 的 `applyImmutable` 维护本地副本，再交给 pi-durable 的 `ConversationTranscript` 拼出完整的对话。断线后从断开处重新 watch，缺口用 `entries` 补。
- CLI 同一时间只 watch 一个对话，就是当前对话。切换时先退订旧对话，再 watch 新对话；当前对话记在 CLI 的 config.json 里，后端不记。
- 模型配置由 `server/model-config` 持有：Harness 每次用到模型时向它取当前的 `Models`；列出模型、换模型前重新读取 models.json，读到写错的文件时保留上次读成功的那份；添加厂商时改写文件。每个对话用哪个模型记在它自己的 `pi.agent` 里，换模型就是改这个文档。
- 一个 tga.db 只能由一个后端进程打开，单实例锁保证这一点。

## 2. 代码地图

```
src/
├─ main.ts
├─ protocol/messages.ts
├─ server/   serve.ts  startup-error.ts  data-dir.ts  models.ts  model-config.ts  harness.ts  execution-env.ts  extension.ts
│            gateway.ts  handlers.ts  conversations.ts
└─ cli/      cli.ts  config.ts  connection.ts  commands.ts  ui/app.ts  ui/add-provider.ts  ui/render.ts
test/
├─ *.test.ts
└─ fixtures/
```

**入口和协议**

- `main.ts`：tga 的入口，按子命令分发；`serve` 和 `cli` 的模块按需加载，`tga --help` 不加载后端的依赖。第一行是 `#!/usr/bin/env -S node --disable-warning=ExperimentalWarning`，用来关掉 node:sqlite 的实验性警告：`npm link` 生成的包装脚本会带上这个参数，直接用 `node src/main.ts` 运行时不经过这一行。
- `protocol/messages.ts`：前后端共用的消息格式。
  - 请求用 pi-schema 描述；`parseRequest()` 解析并校验一帧文字，失败时给出"字段位置：原因"。
  - 回应和推送只有类型，内容是 pi-durable 的类型，用 `import type` 引入。`ResultValue` 列出各种请求成功时的 `value`：`list` 回应里每个对话的摘要是 `ConversationSummary`，模型写成 `ModelRef`（厂商 ID 和模型 ID）。
  - 另外还有错误码 `ErrorCode` 和单条消息的上限 `MAX_MESSAGE_BYTES`。

**后端（server/）**

- `serve.ts`：
  - `startServer()` 按顺序启动后端，返回端口、Harness、根对话、令牌、`failed`（存储出错时完成）和 `close()`。`tga serve` 和测试都用它。
  - 模型配置：读 models.json 启动时用 `fileModelConfig()`；测试直接传入假模型时用 `fixedModelConfig()`，不读也不写文件。建好的配置交给 Harness（取当前的 Models）和网关（请求处理）。
  - `close()` 由 `closer()` 生成，重复调用返回同一个结果。
  - `serveCommand()` 是 `tga serve`：解析参数，打印启动信息，等 Ctrl+C 或存储出错，然后关闭。
  - `reportLine()` 把 pi-durable 的后台报告写成一行日志。
- `startup-error.ts`：`StartupError`，表示预料之中的启动失败，只打印说明。
- `data-dir.ts`：
  - `acquireLock()` 在 `server.lock` 上用 SQLite 的排他锁（`PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE`）实现单实例。进程被强行结束时，操作系统立即释放这个锁。
  - `loadOrCreateToken()` 读写令牌。
- `models.ts`：models.json 的格式。
  - `readModels()` 读取并校验文件，`parseModels()` 校验一份内容，都建好 pi-ai 的 `Models`；有问题时返回问题列表，不抛错。启动、运行中重新读取、添加厂商写入前的检查都用它们。
  - `loadModels()` 是启动时用的：在 `readModels()` 之外再算出默认模型；有问题时抛出 `StartupError`，附上正确写法。
  - 所有密钥放进 `InMemoryCredentialStore`。
  - 内置厂商从 `builtinProviders()` 里取。
  - 其他厂商用 `createProvider()` 加 `openAICompletionsApi()` 注册；认证用环境变量列表为空的 `envApiKeyAuth`，只从凭据存储取密钥。
  - 只注册文件里出现的厂商。
  - `providerForUrl()` 按主机名把接口地址对应到厂商；`withProvider()` 算出写入一个厂商以后的文件内容，不改传入的对象。
- `model-config.ts`：运行中的模型配置 `ModelConfig`。
  - `current()` 返回当前的 Models；`reload()` 重新读取，失败时保留原来的，返回问题列表并写一行日志；`add()` 添加厂商。
  - `fileModelConfig()` 是来自 models.json 的配置。`reload()` 和 `add()` 接在同一条 Promise 链上排队，依次进行。`add()` 读出文件，用 `withProvider()` 算出新内容、`parseModels()` 检查，再由 `writeAtomically()` 写到临时文件、落盘、改名替换，最后换上检查过的那份。
  - `fixedModelConfig()` 是测试用的固定配置，`reload()` 什么都不做，没有 `add()`（添加厂商回 `unavailable`）。
- `harness.ts`：
  - `openHarness()` 先建注册表，依次装上 pi 的 `CodingTools` 和 `tgaExtension(dataDir)`；对话不另外选择扩展，所以所有对话都用这两个。再用 `openNodeSqliteStorage` 打开 tga.db，调 `Harness.open()`，传入 `env: workspaceEnv(dataDir)` 和 `onReport`，其余设置用默认值。之后调 `resume()`。
  - 传给 Harness 的 `models` 是函数（pi-durable 的 `HarnessOptions.models` 接受 `Models | (() => Models)`），每次用到模型时取当前的 Models，换了配置不用重新打开 Harness。
  - `ensureRootConversation()` 调用 `harness.root()`。根对话已存在时，pi-durable 忽略传入的模型。
- `execution-env.ts`：工具的执行环境。
  - `workspaceDir()` 算出对话的工作文件夹 `<数据目录>/workspace/<编号>`，执行环境和系统提示片段共用。
  - `FilteredEnv` 是 `NodeExecutionEnv` 的子类，只覆写 `exec()`：不继承后端的全部环境变量，改传 `filterEnv()` 过滤后的副本（去掉名字含 KEY、TOKEN、SECRET、PASSWORD 的），再加上调用方传的变量，用 `inheritEnv: false` 交给父类；调用方本来就不继承时原样交给父类。`NodeExecutionEnv` 的 `shellEnv` 只能追加和覆盖变量，删不掉，所以在这里换。
  - `workspaceEnv()` 生成交给 Harness 的 `env` 函数：每次先递归建好文件夹，再新建一个 `FilteredEnv`。每次新建没有问题：写和编辑按执行环境的 `id` 和路径排队，所有本机执行环境的 `id` 都一样。
- `extension.ts`：TGA 的扩展 `tga`，由 `tgaExtension(dataDir)` 生成。建扩展时（后端启动时）读一次系统时区，片段和时间标记都用它。
  - 提示词片段 `environment`：内容由 `environmentText()` 按系统、工作文件夹、数据目录和时区拼出。
  - `GenerationTask` 的 `beforeRequest` 钩子：`stampMessage()` 给用户消息加时间标记，返回新的消息，不改原来的；`timeStamp()` 用 `Intl.DateTimeFormat` 的 `longOffset` 格式化，格式化器按时区缓存（每次请求都要给上下文里的每条用户消息加标记，新建一个格式化器比格式化一次慢十几倍）。压缩摘要靠 pi-durable 固定的开头认出来（`SUMMARY_OPENING`，pi 没有导出，这里留了一份副本）。
  - `wrapTool` 改装 CodingTools 的写、编辑、bash，标成 `executionMode: "sequential"`。bash 的执行函数先用 `bashTimeout()` 补上默认超时、限制上限，再交给 pi 的 bash；说明里讲超时的那句换掉，参数用 pi-schema 照原样重建，只改 `timeout` 的说明。`wrapTool` 只按名字找工具，第一个参数新建的工具只用来提供名字（pi 的示例 29 也这样写）。
- `gateway.ts`：`startGateway()` 用 `http.createServer()` 加 `ws` 的 `WebSocketServer({ noServer: true })`。
  - 在 `upgrade` 事件里做握手检查。
  - 每个连接记住是否回应了心跳、开着哪些 watch。
  - 每帧交给 `parseRequest()` 和处理函数。
  - 用 `track()` 登记正在进行的工作，关闭时等它们做完，最多 5 秒。
- `handlers.ts`：`handleRequest()` 处理十一种请求，恰好回一条 `result`。它只通过 `Peer`（发送、watch 表、登记工作）接触连接，不依赖 ws。
  - `watch()` 负责推送的顺序。
  - `create()` 用 `Conversation.agent()` 读出来源对话的模型，再用 `harness.createConversation()` 建一个无归属的对话。
  - `listModels()`、`setModel()` 先调模型配置的 `reload()`；`setModel()` 用 `Conversation.configure({ model })` 改对话的模型。
  - `resolveProvider()`、`addProvider()` 用 `providerForUrl()` 认地址；`addProvider()` 检查 `modelIds` 以后交给模型配置的 `add()`。
- `conversations.ts`：`listConversations()` 列出对话，在一次只读的 `harness.commit()` 里完成。
  - 用 `scanConversations` 分页读出所有对话；每个对话读 `pi.live`（`LiveDoc`）、从前往后第一条用户消息、从后往前第一条消息，再排序。
  - `titleOf()` 把用户消息变成标题。

**CLI（cli/）**

- `cli.ts`：`cliCommand()` 是 `tga cli`：解析参数，读配置，检查是否在终端里，再由 `runUi()` 打开连接和界面。
  - 当前对话变了，由传给连接的 `onConversationChange` 调 `saveCurrentConversation()` 写回 config.json。
  - 退出时，先读掉残留输入、恢复终端，再关闭连接，然后调 `process.exit(0)`（pi-coding-agent 也这样），不让残留的句柄把进程挂住。
- `config.ts`：`loadCliConfig()` 读写 `cli/config.json`，从本机后端复制令牌；`saveCurrentConversation()` 只换掉 `currentConversation`，其他字段照旧。目录和令牌路径由调用方传入，测试用临时目录。
- `connection.ts`：`openConnection()` 返回 `Connection`，有 `state`、`send()`、`abort()`、`list()`、`create()`、`switchTo()`、`models()`、`setModel()`、`resolveProvider()`、`addProvider()`、`close()` 十一个成员。
  - 状态每次变化都换一个新对象，并调用 `onChange`。状态里有当前对话的编号 `conversationId`。
  - 读取类的请求（`list()`、`models()`）共用 `read()`：检查是否连着、发请求，失败时设置失败原因，成功时清除。
  - `setModel()` 要求已连接、没有切换正在进行，不要求待发列表为空。`setModel()`、`addProvider()` 没收到回应就断线时不重发，提示去看结果。
  - 内部负责：请求编号配对、心跳超时、重连间隔（`reconnectDelay()`）、按输入顺序逐条发送（`flush()`）、本地视图和 `ConversationTranscript`、补缺口（`fillGaps()`）、发送前检查大小（`MAX_TEXT_BYTES`）。
  - 切换对话：`canChange()` 检查前提，`switchTo()` 先用 `entries` 确认目标存在，`watchInstead()` 换掉当前对话、退订旧对话、订阅目标。
  - 订阅成功后，当前对话和上次记下的不同（切换过，或回退到了根对话）时，`remember()` 调 `onConversationChange`。连接层不碰配置文件。
  - 不依赖 pi-tui。
- `commands.ts`：斜杠命令。
  - `parseCommand()` 把提交的文字解析成命令、"参数不对"（附上用法）或普通消息。
  - `commandAutocomplete()` 是命令菜单的补全来源：包一层 pi-tui 的 `CombinedAutocompleteProvider`，只在以 `/` 开头时给出命令名，不给文件路径。
- `ui/app.ts`：`startApp()` 在 pi-tui 的 `TuiMainScreen` 上搭界面。
  - 从上到下依次是：对话内容、正在生成的回答、正在运行的工具调用、排队和待发的消息、状态栏、最下面一块。最下面一块是个容器，平时放输入框；打开对话列表、模型列表时换成 pi-tui 的 `SelectList`，`/model add` 时换成添加框，关掉再换回来。换上去的东西记在 `panel` 里，由 `showPanel()` 换上、`closePanel()` 换下。
  - 回车时用 `parseCommand()` 分发。界面自己的提示（`hint`：命令的用法、models.json 的问题、添加成功等）显示在状态栏的失败原因那一行，盖住连接层的失败原因；下次提交或关掉列表、添加框时清除。
  - `openModelList()` 读出模型列表，选中当前模型；`openAddBox()` 打开添加框，识别地址交给 `Connection.resolveProvider()`，填好后先关掉添加框，再由 `addProvider()` 发出请求、显示灰色提示。
  - 条目组件按条目编号缓存，只给新条目建组件；换了对话就清空。
  - 排列条目时，`rememberCalls()` 把回答条目里工具调用的参数按调用编号记进 `calls`，换了对话就清空。结果条目的调用行和正在运行的调用都从这里找参数。回答条目排在它的结果之前，所以通常建结果的组件时参数已经记下了。
  - 例外是回答还在缺口里的结果：建组件时找不到参数，缓存里用 `missingCall()` 记下缺参数的调用编号；补齐缺口、找到参数以后，重建这一条。
  - 按键监听在输入框、列表和添加框之前处理 Esc 和 Ctrl+C。命令菜单、列表或添加框打开时，Esc 交给它们去关。
  - 没发出去的消息，按粘贴的方式放回输入框。
- `ui/add-provider.ts`：`AddProviderBox` 是添加框，实现 pi-tui 的 `Component` 和 `Focusable`。
  - 每一项换一个新的单行输入框 `Input`，焦点跟着转过去：输入框靠焦点给出光标位置，输入法的候选框才会出现在对的地方。
  - 只管填写和显示；识别地址、提交和取消交给调用方。识别期间再按回车不重复发请求。
  - 填的内容不经过输入框 `Editor`，所以不进它的历史；密钥填完后只显示"已填写"。
- `ui/render.ts`：显示规则，只把数据变成 pi-tui 的组件或文字，不碰终端。
  - `entryView()`：条目。工具结果交给 `toolResultView()`：调用行（`callLine()`）、输出的最后几行（`tailLines()`）、"完成"或红色的出错原因；有诊断时内容的最后一项是诊断块，去掉不显示。
  - `LiveToolsView`：正在运行的调用。可以反复 `update()`。
  - 每次工具调用是一个 `ToolCallView`，渲染时按宽度截断每行。工具的参数和输出先经过 `safeLines()`：去掉控制序列、制表符换成空格、按行拆开，再把剩下的控制字符换成空格。
  - `AnswerView`：回答。可以反复 `update()`，复用已有的 Markdown 组件；工具调用块不显示。
  - `liveAnswer()`、`queueText()`、`statusText()`：正在生成的回答、排队和待发的消息、状态栏。`statusText()` 有界面的提示（`Hint`）时显示提示，红色或灰色。
  - `conversationItem()`、`ago()`：对话列表的一行、"多久之前"。
  - `modelItem()`、`currentModel()`、`sameModel()`、`problemsText()`：模型列表的一行、当前模型、比较两个模型、models.json 的问题。
  - 16 色的主题，输入框、命令菜单、对话列表和模型列表共用；灰色 `gray` 也给添加框用。

## 3. 依赖方向和不变量

依赖方向：

- `protocol/` 只描述消息，不依赖 `server/` 和 `cli/`。运行时只依赖 pi-schema；pi-durable、chord 的类型用 `import type` 引入。
- `server/` 和 `cli/` 互不依赖，只通过 `protocol/` 共享消息定义。
- `cli/connection.ts` 不依赖 pi-tui；`cli/ui/` 只通过 `Connection` 拿数据、发请求。出现第二个客户端时，再考虑把 connection 挪到共用的位置。

要一直保持的约束：

- 单实例锁的 SQLite 连接由 `data-dir.ts` 的 `heldLocks` 一直持有。node:sqlite 的连接被垃圾回收时会自动关闭，锁也就丢了，所以不能只靠调用方留着释放函数。
- 所有 pi-durable 调用都用 `BACKGROUND_CONTEXT`。
- watch 的推送顺序固定：先回 `result`，再推送 `watch.value`，之后才推送 `watch.ops`。
  - `watch.value` 用的是建立 watch 时的 `handle.value`。监听函数要等 `watch.value` 发出后才推送增量。
  - 同一连接、同一对话的 watch，在第一次 await 之前就占好位置，同时到达的第二个 watch 会被拒绝。
- 推送要等交给网络（`ws.send` 的回调）后才返回，客户端慢时的积压交给 pi-durable 合并增量，TGA 不另设队列。
- 每个请求恰好回一条 `result`，处理函数里的异常都转成错误码。
- 列出对话只读不写：在一次 `harness.commit()` 里只读数据，不写任何东西，提交照常成功。
- 日志和错误信息不带令牌、密钥和对话内容。配置文件的报错只说位置和原因，不带值；JSON 语法错误只给行号和列号。
- 密钥只出现在 `addProvider` 请求和 models.json 里：CLI 不把它放进状态、提示和输入框的历史，后端不把它写进日志、回应和报错。
- 模型配置只在 `model-config.ts` 里换。重新读取和添加厂商排队进行，不能交错：添加要先读出文件再写回，中间插进别的读写会丢掉别人的改动，或者换上旧的那份。添加写好后直接换上写之前检查过的那份，不再重新读文件。
- Harness 拿到的是取当前配置的函数，不要改成传一份固定的 `Models`：换了配置要对之后的请求马上生效。
- 有副作用的工具（写文件、执行命令，以及以后发消息之类的工具）要在定义里声明 `executionMode: "sequential"`；只读的工具保持默认。这样同一次回答里有先后关系的调用按模型给出的顺序执行，只有读的一轮才同时执行。
- 执行环境只由 `workspaceEnv()` 建：工具起的进程拿到的是过滤后的环境变量。换执行环境时（比如上云后换成容器）要保留这一条。
- 系统提示片段对每个对话必须固定，不能放当前时间之类每次都变的内容：片段一变，pi-durable 就写一条 `pi.system`，厂商那边的缓存也跟着失效。每条消息的时间放在 `beforeRequest` 加的标记里，标记只用于那一次请求，不进存储。
- 工具的参数和输出在 CLI 上显示前，一律经过 `safeLines()`：它们可能来自磁盘上的任意文件，不能让其中的控制序列和控制字符控制终端。
- CLI 重发消息时 `requestId` 不变，由 pi-durable 去重。CLI 只在切换对话时发 `unwatch`，退出时直接断开。
- CLI 只处理当前对话的推送：
  - 推送按 `conversationId` 过滤；
  - 每个 `ConversationTranscript` 只属于一个对话，切换时换新的；
  - 补缺口读回来的结果，对话已经换了就丢掉。

  ws 可能一口气同步交出几条消息，所以切换时要先改当前对话、再发 watch，旧对话迟到的推送、`watch.end` 和补缺口结果才不会写进新视图。
- 切换前先用 `entries` 确认目标对话存在，再退订旧对话。不要改成"订阅失败再订阅回原来的对话"：旧订阅迟到的 `watch.end` 会被当成新订阅结束。
- `ConnectionState` 每次变化都是新对象。界面比较 `view.items` 是不是同一个数组：没变时不重排条目组件。

## 4. 依赖包和工具链

| 包 | 版本 | 用途 |
|---|---|---|
| `@earendil-works/pi-durable` | 1.5.0 | 对话引擎、SQLite 存储、`ConversationTranscript` |
| `@earendil-works/pi-ai` | 1.5.0 | 模型厂商和凭据存储；测试用其中的假模型 `fauxProvider` |
| `@earendil-works/chord` | 1.5.0 | `BACKGROUND_CONTEXT`、`applyImmutable` |
| `@earendil-works/pi-schema` | 1.5.0 | 协议消息的定义和校验 |
| `@earendil-works/pi-tui` | 1.5.0 | CLI 界面 |
| `ws` | 8.23.1 | WebSocket 服务端和客户端 |

- 开发用：`typescript` 7.0.2、`vitest` 4.1.12、`@biomejs/biome` 2.3.5、`@types/node` 24.19.4、`@types/ws` 8.18.2。所有依赖都写精确版本，`.npmrc` 设了 `save-exact=true`。
- `package.json` 用 `"overrides": { "ws": "$ws" }`，让整棵依赖树统一用 ws 8.23.1（见 DECISIONS 2026-12-05）。
- 用 Node 24 直接运行 `.ts` 源码（擦除类型后执行），没有构建步骤。tsc 只做类型检查，打开了 `erasableSyntaxOnly`，导入时写 `.ts` 后缀。
- Windows 上 bash 工具要用 Git Bash（Git for Windows）：pi-durable 先找 `Program Files\Git\bin\bash.exe`，再找 PATH 里的 bash。测试里的工具调用也用它。
- 脚本：
  - `npm run check`：tsc；
  - `npm run lint`：biome check；
  - `npm test`：vitest run。

  三者只检查 `src/`、`test/` 和 `vitest.config.ts`。
- `.gitattributes` 让文本文件统一用 LF：本机检出时转成 CRLF，biome 要求 LF。
- 本机的 `pi/` 是 pi 仓库 v1.5.0 的克隆，git 忽略，不在仓库里。
  - 用来查 pi-durable、pi-ai、chord 的源码和规范。pi-tui 不在克隆里，看 `node_modules` 里的包。
  - `pi/` 有自己的 package.json，不要在里面运行 npm 脚本：它的 `check` 会直接改文件。

## 5. 测试

- 测试都在 `test/`，用 vitest。每个用例用自己的临时数据目录，端口传 0。
- 只用虚构数据，不读开发者的 models.json、密钥和 `~/.tgagent`。
- 夹具（`test/fixtures/`）：
  - `faux-models.ts`：pi-ai 的假模型 `fauxProvider`，可以预设回答，设定吐字速度和上下文窗口。
  - `test-server.ts`：在本进程里启动后端，测试结束时关闭后端、删除目录。`startTestServer()` 用假模型；`startFileServer()` 先在临时数据目录里写好 models.json，厂商用虚构的地址和密钥，不请求模型。
  - `test-client.ts`：协议测试用的 WebSocket 客户端，按请求编号配对回应，用 `applyImmutable` 维护本地视图。
  - `child-server.ts`、`start-server.ts`：在子进程里启动后端，给需要强行结束进程的用例（单实例、崩溃重启）用。
  - `tcp-proxy.ts`：CLI 和后端之间的 TCP 代理。可以切断连接、拒绝新连接、丢掉一个方向的数据，或者暂停读取后端发来的数据（模拟客户端不读数据）。
  - `emit-sigint.ts`：在 Windows 上，Node 给子进程发 SIGINT 等于强行结束它。所以子进程用 `node --import` 预先加载这个文件：标准输入每收到一行 `SIGINT`，就触发一次 SIGINT 事件。
  - `fake-terminal.ts`：实现 pi-tui `Terminal` 接口的假终端，用来测试界面的按键和显示。
  - `view.ts`：把 `TranscriptView` 展开成完整的视图，再从中取出用户消息、回答等。
- 几种不好测的情况：
  - 心跳：后端的心跳用 vitest 的假定时器，只替换 `setInterval`。CLI 的心跳超时只替换 `setTimeout`、`clearTimeout`，配合一个从不 ping 的简易后端。不为测试加配置项。
  - 压缩：用 pi-durable 的默认设置触发。把假模型的上下文窗口设成 3 万，发几条约 1 万 token 的消息。
  - 存储出错：测试进程另开一个连接，拿住 tga.db 的写锁。后端提交时等 5 秒（pi-durable 的默认值）拿不到锁，就会报错。
  - `tga serve` 和 `tga cli` 两个命令：在子进程里运行。`tga cli` 把主目录（`HOME`、`USERPROFILE`）指向临时目录。
  - 列出对话不写存储：先等回答的进度写入落定（最多推迟 1 秒），再在列出前后各用只读连接读一次 `durable_metadata` 的 `next_id`、`next_seq`，两者不变。
  - 切换对话时旧对话的推送：`connection.test.ts` 里有一个简易后端，可以扣住某个回应，等切换以后再放出旧对话的推送、`watch.end` 和补缺口结果，检查它们没有进入新视图。
  - 命令菜单、列表和添加框：用假终端打字、按键。它们是异步出现的，等它们出现在输出里再按下一个键。pi-tui 只写出变了的行，画面和上一次一样时什么都不写，所以要等的是每一步的新画面。
  - 换模型以后的回答：假模型有 faux-1、faux-2 两个，换成 faux-2 后发消息，看回答记的模型；正在回答时换，正在进行的回答仍是 faux-1。
  - 重新读取和添加以后，发给厂商的请求用了哪个模型、哪个密钥：`model-requests.test.ts` 在 127.0.0.1 上起一个假厂商，models.json 里的自定义厂商指向它；它记下每个请求的密钥和模型，一律回 401。
  - 改名替换 models.json 失败：`model-config-write-failure.test.ts` 用 `vi.mock` 换掉 `node:fs/promises` 的 `rename`，让它失败，检查临时文件已删掉、原文件没变。单独一个文件，不影响其他测试。
  - 密钥：添加成功和各种失败时，收集后端日志和回应，检查都不含密钥。
  - 工具调用：假模型用 pi-ai 的 `fauxToolCall` 预设调用（回答的 `stopReason` 是 `toolUse`），工具真的在临时数据目录的工作文件夹里执行。
  - 环境变量：测试进程里临时设几个虚构的变量，bash 用内置的 `export -p` 列出变量。不用 `env`：PATH 里可能有同名的脚本挡住它（比如 uv 放在 `~/.local/bin` 里的 env）。
  - 执行顺序：同一轮里先让 bash 慢慢写文件（`sleep 1`）、再读它，同时执行的话读会找不到文件。先写再用 bash 读测不出来：写文件比启动 bash 快得多。另外检查装好以后各工具的 `executionMode`。
  - 超时和中止：命令过 2 秒会写一个标记文件；超时（1 秒）或中止以后再等 2.5 秒，标记文件没有出现，说明命令被结束了，不只是回答停了。中止前先等输出里出现 started，确保命令真的在运行。
  - 系统提示和时间标记：假模型的回答函数记下每次请求的消息，从系统消息的 `sections.environment` 取片段。时间的格式用固定的时区测（包括有夏令时的柏林），不依赖本机时区；和后端对比时用测试进程读到的系统时区，两者在同一个进程里。
  - 工具调用的显示：显示规则用构造好的条目和状态测；界面另有一条接真实后端，让假模型调用 bash，检查调用行、输出和出错原因。
- 真实终端里的显示、中文输入法和按键，由开发者手动验证。
