# 架构说明

本文写代码怎么组织：各模块和文件管什么、依赖方向、要一直保持的约束、依赖包和工具链、测试方法。产品行为见 [SPEC.md](./SPEC.md)，取舍的理由见 [DECISIONS.md](./DECISIONS.md)。文件的职责有变化时，同步改本文。

## 1. 总览

```
tga cli（开发者的终端）
  cli/ui           pi-tui 界面：显示对话，读按键，斜杠命令，对话列表、模型列表和添加框
      ↑ 状态     ↓ 发送、中止、新建、列出、切换，列出模型、换模型、添加厂商
  cli/connection   连接与同步：请求配对、心跳、重连、重发、补缺口、切换对话
      ⇅ 一条 WebSocket，消息格式定义在 protocol/；连服务器上的后端时经 SSH 隧道
tga serve（后端进程，只监听 127.0.0.1；服务器上由 systemd 以 tga 账户常驻）
  server/gateway   握手检查、心跳、连接、分发请求、推送
      ↓ 请求     ↑ watch 的视图和增量
  server/handlers  对话：watch / unwatch / submit / abort / entries / create / list
                   模型：models / setModel / setDreamModel / resolveProvider / addProvider
                   笔记：attachedNotes；有新的附上记录时网关推送 notes.attached
      ↓                           ↓ 重新读取、添加厂商
  pi-durable 的 Harness  ←取模型─  server/model-config ⇄ models.json
      │  装着 pi 的 CodingTools（读、写、编辑、bash）
      │  和 server/extension（系统提示片段、时间标记、改装写编辑 bash、外部内容提示）
      │  extension 里的网页工具 server/web：web_search → Exa 公开 MCP；web_fetch → 网站、Jina Reader
      │  独立扩展 tga-mcp 里的工具 server/mcp → mcp.json 配置的 HTTP 服务和本机或容器内的 stdio 服务
      │  extension 里的 TGA.md：server/tga-md ⇄ <数据目录>/TGA.md（每次请求前读，edit_tga_md 改）
      │  extension 里的笔记：server/memory ⇄ <数据目录>/memory/（笔记文件、全文索引和笔记的向量 index.db、附上记录）、<数据目录>/models/（向量模型）
      │     note 和 recall 用；发请求前的钩子给用户消息附上笔记
      │     对话的索引：经只读提交读 tga.db 的条目，补进 index.db（启动后在后台补，搜对话前补）
      │  extension 里的任务：定时任务 server/schedule、后台命令 server/background、子 agent server/subagent 和送信 server/relay
      │  extension 里的 skill 目录：server/skills ⇄ <数据目录>/workspace/skills/（每次准备请求时看一遍，只读每个 SKILL.md 的开头那段；启动时写进内置的两个）
      │  extension 里的记忆整理 server/dreaming：所有主对话共用一份模型选择和一个定时唤醒任务（任务建在 #1 上，后端服务在任务的定义里带着）
      │  独立扩展 tga-report 里的回报 server/router/report.ts：worker 每答完一轮，往 Router（#1）写几条条目（写入，不叫醒它）
      │  独立扩展 tga-router 里的 Router server/router：工具 worker 建 worker、派活；请求前附上各 worker 的情况 ⇄ <数据目录>/router/cards.jsonl
      │     片段读 <数据目录>/TGA-Router.md。#1 只选用 tga-router，别的对话用其余的扩展
      ├─ 每次准备请求、调用工具时建执行环境 → server/execution-env
      │     ⇅ 一条 pi-env 连接（守护进程的标准输入输出），所有对话共用
      │  pi-env 的守护进程 → 工作文件夹、bash（Windows 上是 Git Bash）
      │     本机模式：直接在本机启动，和后端同一个账户，工作文件夹是 workspace/<编号>/
      │     容器模式（--sandbox）：用 podman exec 在容器里启动，工作文件夹是容器里的 /workspace/<编号>/
      │     子 agent 的工作文件夹在主对话的文件夹里：…/<主对话编号>/a<编号>/
      ↓
  tga.db（SQLite，所有对话）
```

- 内核是 pi-durable 1.5.0：对话、条目、run、排队、中止、自动压缩、工具调用、重启后接着做，都由它完成。TGA 只做外围：进程和数据目录、模型配置、网络、界面，以及工具的执行环境、系统提示、时间标记、两个网页工具、TGA.md 和笔记，还有 Router 的分发（`server/router/`）。
- 对话选用哪些扩展：Router（#1）只选用 `tga-router`（`harness.ts` 的 `ensureRootConversation()`）；别的对话（worker 和子 agent 的子对话）用默认选用的，就是装上的其余扩展：CodingTools、`tga`、`tga-report` 和 `tga-mcp`（`defaultSettings()`）。挂在 #1 名下的记忆整理任务不靠 #1 选用的扩展：pi-durable 按任务的名字在所有装上的扩展里找它的定义，整理要的后端服务在定义里带着。
- 读、写、编辑、bash 用 pi 自带的 CodingTools，TGA 自己的扩展 `tga` 用 `wrapTool` 改装其中三个。网页工具 `web_search`、`web_fetch` 由 TGA 自己实现（`server/web/`），也装在这个扩展里：搜索用 pi-mcp 连 Exa 的公开 MCP，抓取用自己的受检查下载，必要时经 Jina Reader。TGA.md 也由这个扩展接入（`server/tga-md`）：片段 `tga_md` 每次请求前读文件，工具 `edit_tga_md` 修改它。笔记也是（`server/memory/`）：后端启动时建一个 `Memory`（笔记文件、全文索引、附上记录、对话的索引和两个队列），工具 `note`、`recall` 经它读写，发请求前的钩子经它给用户消息附上笔记，片段 `memory` 是一段固定的说明；网关经它回答 `attachedNotes`、推送 `notes.attached`。搜对话用的消息从 tga.db 的条目派生：后端开始监听以后在后台补一次，每次搜对话前再补上新的。skill 的目录也是（`server/skills/`）：后端启动时建一个 `Skills`，片段 `skills` 每次准备请求时经它看一遍 `workspace/skills/`，路径按这次请求的执行环境写；手册的全文和脚本由模型用读和 bash 经执行环境去碰，后端只读每个 SKILL.md 的开头那段。执行环境由 `server/execution-env` 按对话建：读、写、编辑、bash 的文件读写和命令都交给 pi-env 的守护进程，后端自己不替模型打开文件、不起命令。片段 `environment` 要写的东西从执行环境对象上取，工作文件夹由守护进程建。守护进程在本机启动（本机模式）还是在 Podman 容器里启动（容器模式，`tga serve --sandbox`），只在 `openExecution()` 里有分别；容器的创建、启动、资源上限和网络限制不归后端管（`deploy/sandbox/`）。
- 同步用 pi-durable 为远程客户端设计的 watch：后端把对话视图（最近的条目窗口和状态文档）和之后的增量原样转发；CLI 用 chord 的 `applyImmutable` 维护本地副本，再交给 pi-durable 的 `ConversationTranscript` 拼出完整的对话。断线后从断开处重新 watch，缺口用 `entries` 补。
- CLI 同一时间只 watch 一个对话，就是当前对话。切换时先退订旧对话，再 watch 新对话；当前对话记在 CLI 的 config.json 里，后端不记。
- 模型配置由 `server/model-config` 持有。Harness 每次用到模型时向它取当前的 `Models`。列出模型、换模型前重新读取 models.json，读到写错的文件时保留上次读成功的那份。添加厂商时改写文件。聊天模型记在各对话自己的 `pi.agent` 里，记忆整理模型记在整个后端共用的 `tga.dreaming` 文档里。
- 一个 tga.db 只能由一个后端进程打开，单实例锁保证这一点。

## 2. 代码地图

```
src/
├─ main.ts
├─ protocol/ messages.ts  details.ts
├─ shared/   atomic-write.ts  time-parts.ts  text.ts  serial-queue.ts  abort.ts
├─ server/   serve-command.ts  serve.ts  startup-error.ts  data-dir.ts  config-json.ts  models.ts  model-config.ts  harness.ts  execution-env.ts  extension.ts
│            mcp/config.ts  mcp/connect.ts  mcp/services.ts  mcp/stdio.ts  mcp/sandbox-stdio.mjs  mcp/tools.ts
│            gateway.ts  handlers.ts  conversations.ts  tasks.ts  tga-md.ts  text-file.ts  compaction-summary.ts  header-line.ts  storage.ts  relay.ts
│            memory/notes.ts  memory/search-index.ts  memory/recall.ts  memory/history.ts  memory/memory.ts  memory/tools.ts  memory/embedder.ts  memory/scoring.ts
│            schedule/cron.ts  schedule/task.ts  schedule/tool.ts
│            dreaming/task.ts  state.ts  run.ts  source.ts  input.ts  request.ts  extract.ts  batches.ts  plan.ts  validate.ts
│                      write.ts  report.ts
│            background/command.ts  background/bash.ts
│            subagent/child.ts  subagent/text.ts  subagent/tool.ts
│            router/worker.ts  router/prompt.ts  router/dispatch.ts  router/cards.ts  router/tool.ts  router/compaction.ts  router/extension.ts  router/report.ts
│            skills/catalog.ts  skills/builtin.ts  skills/builtin/<名字>/SKILL.md
│            web/address.ts  web/download.ts  web/extract.ts  web/extract-thread.ts  web/web-fetch.ts  web/web-search.ts  web/error-reason.ts
└─ cli/      cli.ts  config.ts  connection.ts  commands.ts  ui/app.ts  ui/add-provider.ts  ui/info-panel.ts  ui/usage-panel.ts  ui/tasks-panel.ts  ui/mcp-panel.ts  ui/render.ts
test/
├─ *.test.ts
└─ fixtures/
deploy/      tga.service  backup.sh  tga-backup.service  tga-backup.timer  README.md
             sandbox/Containerfile  sandbox/create.sh  sandbox/tga-sandbox.service  sandbox/user-limits.conf
.github/workflows/ci.yml
```

**入口和协议**

- `main.ts`：tga 的入口，按子命令分发；`serve` 和 `cli` 的模块按需加载，`tga --help` 不加载后端的依赖。`tga serve` 也是先解析参数、再加载后端（`serve-command.ts`）。第一行是 `#!/usr/bin/env -S node --disable-warning=ExperimentalWarning`，用来关掉 node:sqlite 的实验性警告：`npm link` 生成的包装脚本会带上这个参数，直接用 `node src/main.ts` 运行时不经过这一行。
- `protocol/messages.ts`：前后端共用的消息格式。
  - 请求用 pi-schema 描述；`parseRequest()` 解析并校验一帧文字，失败时给出"字段位置：原因"。编号字段（`PositiveId`）限在最大安全整数以内：更大的数传给 pi-durable 会抛 RangeError，被当成内部错误。
  - 回应和推送只有类型，内容是 pi-durable 的类型，用 `import type` 引入。`ResultValue` 列出各种请求成功时的 `value`：`list` 回应里每个对话的摘要是 `ConversationSummary`，模型写成 `ModelRef`（厂商 ID 和模型 ID），附上的笔记写成 `AttachedNoteSummary`（编号和内容），`attachedNotes` 的回应和 `notes.attached` 推送都用它；`usage` 的回应就是 pi-durable 的 `UsageState`；`tasks` 的回应是后端的时钟 `now` 加分组 `TaskGroup`，每项是 `TaskItem`（定时任务、后台命令、子 agent 三种，按 `kind` 分）。
  - 另外还有错误码 `ErrorCode` 和单条消息的上限 `MAX_MESSAGE_BYTES`。
- `protocol/details.ts`：后端写、CLI 读的另外两样东西的形状，只有类型和几个名字，不引任何包。
  - 各工具结果里给界面看的 `details`：`WorkerDetails`、`SubagentDetails`、`ScheduleDetails`、`NoteDetails`、`RecallDetails`、`WebSearchDetails`、`WebFetchDetails`、`TgaMdDetails`、`BackgroundBashDetails`、`McpDetails`。
  - Router 对话里回报条目的种类名（`WORKER_INPUT_ENTRY`、`WORKER_ANSWER_ENTRY`、`WORKER_FAILED_ENTRY`）和各自 `data` 的类型，起因 `ReportCause`；Router 给 worker 的备注两栏的开头 `SCOPE_LABEL`、`BACKGROUND_LABEL`。
  - 后端各工具用 `satisfies` 或有类型的变量按这里的类型写（可选的字段不用展开写：展开进来的字段编译时不查名字）；CLI 的 `ui/render.ts` 用 `fieldsOf<T>()` 按这里的字段名读。改字段要先改这里，哪一边没跟上编译就报错。tga.db 里存着以前写下的结果，形状可能是旧的，所以 CLI 读的时候仍然逐个字段查类型。

**后端（server/）**

- `serve-command.ts`：`serveCommand()` 是 `tga serve`：解析参数，参数没问题时才用动态 import 加载 `serve.ts`，交给 `runServer()`。它只用 Node 自带的模块，所以 `tga serve --help` 和参数出错时不加载后端（pi-durable、pi-mcp 等），马上就有输出。`--sandbox` 由 `sandboxProblem()` 检查：不是 Linux、容器名不合规时给出原因。容器名会成为 `podman` 的一个参数，所以不能以减号开头；它导出给测试用，平台作为参数传入，哪个系统上都测得到两种情况。
- `serve.ts`：
  - `startServer()` 按顺序启动后端，返回端口、Harness、`Memory`（测试用它等后台的向量工作）、根对话（Router）、《日常》（`daily`，测试在它里面和 TGA 对话）、令牌、`failed`（存储出错时完成）和 `close()`。`tga serve` 和测试都用它。数据目录用 0o700 建；拿到单实例锁以后先清理 models.json 和 TGA.md 残留的临时文件（`removeLeftoverTemps()`）。网关开始监听以后才在后台调用 `McpServices.reload()` 发现工具，随即调 `harness.resume()`，然后用 `memory.startBackfill()` 在后台补对话的索引（读条目用 `harness.commit()` 的只读提交，不等它补完），给了 `embedder` 时再用 `memory.startVectors()` 在后台准备向量器（`tga serve` 给 `prepareEmbedder()`；测试给假的，或者不给，不给就不用向量）；启动失败时按 `closer()` 的顺序释放已经拿到的网关、Harness、Exa 和 MCP 服务的连接、执行环境、全文索引和锁。
  - 模型配置：读 models.json 启动时用 `fileModelConfig()`；测试直接传入假模型时用 `fixedModelConfig()`，不读也不写文件。建好的配置交给 Harness（取当前的 Models）和网关（请求处理）。
  - 建一个 `ExaConnection`（不联网），和只给测试用的 web_fetch 参数、写日志的函数一起交给 `openHarness()`。`ServerOptions.web` 是只给测试用的网页工具参数，分 `fetch`、`exa` 两组，`tga serve` 不传。启动失败时也断开 Exa 的连接。
  - 用 `openExecution()` 建工具的执行环境（这时不启动守护进程，也不检查容器），把它的 `env` 函数交给 `openHarness()`。执行环境和 `McpServices` 使用同一个 `ServerOptions.sandbox`。指定容器名就进入容器模式。
  - 用 `Memory.open()` 打开笔记和全文索引（`server/memory/memory.ts`），交给 `openHarness()`。启动失败时也关掉全文索引。
  - 打开 Harness 之前用 `writeBuiltinSkills()`（`server/skills/builtin.ts`）写进内置的 skill，它不抛错；再建一个 `Skills`（`server/skills/catalog.ts`，这时不读文件夹），交给 `openHarness()`。
  - 先用 `dreaming/task.ts` 的 `dreamingTask()` 建记忆整理任务的定义：整理要的 Harness、提交记录的查询、`Memory` 和数据目录在定义里带着，任务醒来时才取。同一个定义装进 TGA 扩展，也交给网关（`setDreamModel()` 建任务用），并放在 `Server.dreaming` 上给测试用。
  - 交给 `openHarness()` 的应用扩展有三个，按这个顺序：TGA 扩展（`tgaExtension()`）、回报的扩展（`router/report.ts` 的 `reportExtension()`：回报任务要的 `scanSubmissions` 也是用到时才取）和 Router 的扩展（`router/extension.ts` 的 `routerExtension()`：卡片要读 tga.db，也是用到时才取 Harness）。打开以后先 `ensureRootConversation()`，再用 `router/worker.ts` 的 `ensureDaily()` 确保《日常》存在。
  - `ServerOptions.clock` 是只给测试用的 Harness 时钟（`now` 和 `setTimer`），原样交给 `openHarness()`。`tga serve` 不传。网关和 Router 的卡片也拿它的 `now`（没给时是 `Date.now`），用于 `tasks` 回应、计算记忆整理首次唤醒的时间和卡片上的"当天"。
  - `close()` 由 `closer()` 生成，重复调用返回同一个结果。顺序：停止接受新连接，停下后台补对话的索引和笔记的向量（`memory.stopBackground()`：补完正在补的那一批，中止模型文件的下载，补算完正在算的那一条，再释放向量器），关闭 Harness，同时断开 Exa 和配置的 MCP 服务的连接，断开执行环境的连接，关掉全文索引，关闭所有连接，释放锁。
  - `runServer()` 是 `tga serve` 解析完参数以后的部分：启动后端，打印启动信息（最后一行写明工具在哪里执行，按 `startServer()` 实际收到、记在 `Server.sandbox` 上的容器名写，不按命令行参数写：参数没传到后端时，这一行就对不上），等 Ctrl+C 或存储出错，然后关闭。
  - `reportLine()` 把 pi-durable 的后台报告写成一行日志：种类，报告里有的任务、没有任务时的对话、扩展名、原因、重启次数、出错的宿主回调，最后是错误。导出给测试用。
- `startup-error.ts`：`StartupError`，表示预料之中的启动失败，只打印说明。
- `data-dir.ts`：
  - `acquireLock()` 在 `server.lock` 上用 SQLite 的排他锁（`PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE`）实现单实例。进程被强行结束时，操作系统立即释放这个锁。
  - `loadOrCreateToken()` 读写令牌。
- `config-json.ts` 的 `readJson()` 为 models.json 和 mcp.json 共用。严格按 UTF-8 解码，去掉文件开头的 BOM，解析失败时只报位置和原因。只有文件不存在时才使用调用方指定的缺省值。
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
  - `fileModelConfig()` 是来自 models.json 的配置。`reload()` 和 `add()` 排在同一条队里（`shared/serial-queue.ts` 的 `SerialQueue`），依次进行。`add()` 读出文件，用 `withProvider()` 算出新内容、`parseModels()` 检查，再由 `writeAtomically()`（`shared/atomic-write.ts`）写到临时文件、落盘、改名替换，最后换上检查过的那份。
  - `fixedModelConfig()` 是测试用的固定配置，`reload()` 什么都不做，没有 `add()`（添加厂商回 `unavailable`）。
- `harness.ts`：
  - `openHarness()` 先建注册表，装上 pi 的 `CodingTools`，再按顺序装上 `serve.ts` 传入的工厂生成的应用扩展（TGA 扩展、回报、Router）。工厂接收 `abortTask`，具体功能和依赖由调用方组装。注册表一并交给 `startServer()`，供 `McpServices` 在工具就绪时装上 `tga-mcp`。再用 `openNodeSqliteStorage` 打开 tga.db，调 `Harness.open()`，传入调用方给的 `env` 函数（`Execution.env`，经 `subagent/child.ts` 的 `subagentEnv()` 包一层：异步，读对话上的 `tga.subagent`，子对话填上 `parent`）、`onReport`、设置和测试用的时钟（`Clock`，给了才传 `now`、`setTimer`）。不调 `resume()`，由 `startServer()` 在开始监听以后调。
  - 设置是函数 `() => defaultSettings(registry)`，Harness 每次用到时现算默认选用的扩展：注册表里装了的，去掉 Router 的扩展 `tga-router`，按安装的先后。所以后装的 `tga-mcp` 一装上，worker 下一次请求就有它的工具，Router 没有。其余设置用 pi-durable 的默认值。
  - `abortTask` 是给 `schedule` 取消定时任务用的函数：工具接口里没有能中止别人的任务的操作，要用 `Harness.abortTask()`，可扩展要在 Harness 打开之前装好。所以先交给扩展一个函数，`Harness.open()` 成功以后才接上打开的 Harness；在那之前调用（正常不会发生）抛错。
  - 传给 Harness 的 `models` 是函数（pi-durable 的 `HarnessOptions.models` 接受 `Models | (() => Models)`），每次用到模型时取当前的 Models，换了配置不用重新打开 Harness。
  - `ensureRootConversation(harness, registry, model)` 调用 `harness.root()`，再用 `configure({ extensions })` 让 #1 只选用 `tga-router`（从注册表按名字取，没装上就抛错）。每次启动都配置一遍，已经是这样时 pi-durable 不写任何东西。根对话已存在时，pi-durable 忽略传入的模型。
- `execution-env.ts`：工具的执行环境。
  - `openExecution({ dataDir, sandbox, log })` 建后端的执行环境 `Execution`，`startServer()` 调用一次。`sandboxExec()` 给 pi-env 和 stdio MCP 生成相同的 `podman exec --interactive` 命令前缀。

    | | 本机模式（不给 `sandbox`） | 容器模式（`sandbox` 是容器名） |
    |---|---|---|
    | 启动守护进程的命令 | pi-env 包里本机平台的守护进程（`localDaemon()`）。写成函数：这个系统没有对应的守护进程时，是用到工具时出错，不是后端启动不了 | `podman exec --interactive <容器名> /opt/pi-env/pi-env`。`podman exec` 不把后端的环境变量带进容器 |
    | 执行环境的 `id` | `tga-local` | `tga-sandbox:<容器名>` |
    | 工作文件夹（`cwd`） | `workspaceDir()`：`<数据目录>/workspace/<编号>`；子对话（给了 `parent`）是主对话的那个加 `a<编号>` | `/workspace/<编号>`，容器里的路径；子对话是 `/workspace/<主对话编号>/a<编号>` |
    | `place` | `{ kind: "local", platform, dataDir }` | `{ kind: "sandbox" }` |

    - 容器里的 `/workspace` 是导出的常量 `SANDBOX_WORKSPACE`，片段 `skills` 也用它写容器里 skill 文件夹的路径。
    - pi-env 在第一次请求时才启动守护进程，断了以后下一次请求再启动。所以容器不可用时后端照常启动，容器恢复以后自动连上。
    - `env({ conversationId, parent })` 只新建一个 `WorkspaceEnv`，不做任何读写；经 `subagentEnv()` 交给 Harness。`parent` 是子对话的主对话编号：工作文件夹算到主对话的文件夹里（文件夹名是 `header-line.ts` 的 `subagentLabel()`），`main` 记下主对话的编号和工作文件夹，浏览器的会话名仍按自己的编号。
    - `close()` 断开连接。
  - `WorkspaceEnv` 是 pi-env 的 `RemoteExecutionEnv` 的子类，当前目录是对话的工作文件夹。
    - 带着 `place`（执行环境在哪里），片段 `environment` 按它写；带着 `browserSession`（`tga-<对话编号>`），执行命令时用；子对话的还带着 `main`（`MainWorkspace`：主对话的编号和工作文件夹），片段 `environment` 和 bash 的改装靠它认出子 agent。
    - 只覆写 `exec()`：
      - 先让守护进程递归建好工作文件夹（工作目录不存在时守护进程拒绝执行）。
      - 给命令加上 `AGENT_BROWSER_SESSION=<browserSession>`，调用方自己传了同名的变量时以调用方的为准。agent-browser 按它分会话，所以每个对话用自己的浏览器（B-4）。由执行环境加而不靠模型写 `--session`：每条 bash 是新的 shell，模型设的变量留不到下一条。容器模式的系统提示写明会话已经分好，不然模型会照 agent-browser 的手册自己生成会话名（`extension.ts`）。
      - 本机模式下再把环境变量换成 `filterEnv()` 过滤后的副本（去掉名字含 KEY、TOKEN、SECRET、PASSWORD 的），加上前一条的变量和调用方传的，用 `inheritEnv: false` 交给父类；调用方本来就不继承时不加副本。本机的守护进程带着后端的全部环境变量，所以不能让命令继承它；容器里的守护进程只有容器自己的，照常继承，前一条的变量叠加在上面。
  - `EnvConnection` 是 pi-env 的 `Connection` 的子类，只改出错说明：`info()`、`session()`、`request()` 抛出连接类的失败（`isConnectionLost()`）时，换成"执行环境不可用：<原因>"。执行环境的每个操作都经过这三个方法，所以读、写、编辑、bash 的说明一起变。`lostReason()` 从 pi-env 的说明里取出一行原因，导出给测试用；它认 pi-env 1.5.0 在启动命令的输出前面加的那一行 `remote stderr:`。
  - `logOutput()` 把 pi-env 交出的诊断输出逐行写进后端日志：去掉控制序列和控制字符，开头加"执行环境："，截到 200 个字符。
- `extension.ts`：TGA 的扩展 `tga`，由 `tgaExtension(dataDir, web, memory, skills, abortTask, dreaming, shownTitle)` 生成。worker 和子对话选用它，Router 不选用（`harness.ts`）。片段、时间标记、定时任务和后台命令共用 `shared/time-parts.ts` 的 `SYSTEM_TIME_ZONE`（后端启动时读到的系统时区）。
  - 工具：`createWebSearchTool(web.exa)`、`createWebFetchTool(web.fetch, web.log)`、`createEditTgaMdTool(dataDir)`、`createNoteTool(memory)`、`createRecallTool(memory, shownTitle)`、`createScheduleTool(schedule, timeZone, abortTask)` 和 `createSubagentTool(relay)`，按这个顺序。CodingTools 先装，新加的工具都排在工具清单的最后，pi-durable 对已有的对话只是加上它们。
  - 任务：定时任务的定义 `scheduleTask(timeZone)`（`schedule/task.ts`）和后台命令的定义 `backgroundTask(timeZone)`（`background/command.ts`）放在扩展的 `tasks` 里，还有送信任务 `relayTask(subagentReport)`（`relay.ts`，送回的消息按 `subagent/text.ts` 写）和锚任务 `anchorTask`（`subagent/child.ts`），pi-durable 按名字 `tga.schedule`、`tga.bg-command`、`tga.relay`、`tga.subagent-anchor` 找到它们；同一个定义也交给建任务的工具用（`schedule` 工具、改装后的 bash、`subagent` 工具）。记忆整理任务的定义 `dreaming`（`tga.dreaming`）由 `serve.ts` 用 `dreamingTask()` 建好传进来：任务建在 #1 上，#1 不选用这个扩展，pi-durable 找任务的定义时照样按名字在所有装上的扩展里找到它。后台命令的定义两种系统都装：Windows 上的 bash 不建这种任务，但打开 Linux 上建的 tga.db 时留下的任务照常能结束。
  - `ToolTask` 的 `afterTool` 钩子 `markExternal()` 在网页工具成功时给 `output` 加上 `EXTERNAL_CONTENT_NOTICE`。`mcp__` 开头的工具只要带回服务原文就加上 `MCP_CONTENT_NOTICE`，包括服务给出的工具错误。本地诊断和其他工具结果保持原样。
  - 提示词片段 `tga_md`、`memory`、`environment` 和 `skills`，按这个顺序。`tga_md` 每次渲染时用 `readTgaMd()` 读文件、`tgaMdSection()` 拼出内容，没有内容时不放；`memory` 是固定的 `MEMORY_SECTION`（`memory/tools.ts`）；`environment` 由 `environmentSection()` 从这次请求的执行环境（pi-durable 交给片段的 `env`，就是 `Execution.env()` 建的 `WorkspaceEnv`）取工作文件夹和 `place`：本机模式由 `environmentText()` 按系统、工作文件夹、数据目录和时区拼出，容器模式由 `sandboxEnvironmentText()` 按工作文件夹和时区拼出；子对话另给 `mainWorkspace`（`WorkspaceEnv.main`），两者都多写一句上一级是主 agent 的工作文件夹，本机模式的"不要读取"以它为界，并放过 skill 文件夹（`localSkillsRoot()`）；讲时间标记的那一句两种模式共用（`timeLine()`），最后一句"长的结果写进文件"（`RESULTS_LINE`，C-1）也是。`skills` 由 `skillsSectionFor()` 先用 `Skills.catalog()` 看一遍文件夹，再交给 `skillsSection()` 拼出全文，路径按执行环境的 `place` 写：容器模式是 `SANDBOX_WORKSPACE` 下的 `skills`，本机模式是 `localSkillsRoot()`（按 `place.platform` 拼，Windows 上换成正斜杠）。`environment` 和 `skills` 拿不到 `WorkspaceEnv` 时都抛错。
  - `GenerationTask` 的 `beforeRequest` 钩子：先交给 `memory.attach()` 附上笔记（给它一个从新到旧读这个对话条目的函数，用 pi-durable 的 `HookApi.entries`），再用 `stampMessage()`（导出，Router 的扩展也用）给用户消息加时间标记，返回新的消息，不改原来的；`timeStamp()` 用 `shared/time-parts.ts` 的 `timeParts()` 拆出日期、星期、时分和时差。压缩摘要靠 pi-durable 固定的开头认出来（`compaction-summary.ts`）。
  - `wrapTool` 改装 CodingTools 的写、编辑，标成 `executionMode: "sequential"`；bash 的改装是 `background/bash.ts` 的 `bashWrap()`，`background` 按 `process.platform === "linux"` 给。`wrapTool` 只按名字找工具，第一个参数新建的工具只用来提供名字（pi 的示例 29 也这样写）。
- `gateway.ts`：`startGateway()` 用 `http.createServer()` 加 `ws` 的 `WebSocketServer({ noServer: true })`。
  - 在 `upgrade` 事件里做握手检查。
  - 每个连接记住是否回应了心跳、开着哪些 watch。
  - 每帧交给 `parseRequest()` 和处理函数；处理函数的上下文里有 Harness、模型配置、MCP 服务、记忆、整理任务的定义（`setDreamModel()` 建任务用）、日志、关闭状态和时钟 `now`（pi-durable 的提交里没有时钟，要从外面给）。
  - 用 `memory.onAttached()` 接附上记录的变化，推送 `notes.attached` 给开着这个对话的 watch 的连接（推送也用 `track()` 登记）；停止接受新连接时取消。
  - 用 `track()` 登记正在进行的工作，关闭时等它们做完，最多 5 秒。WebSocket 连接都关完以后，用 `server.closeAllConnections()` 断开还没发完 HTTP 请求的连接（升级成 WebSocket 的连接不归 HTTP 服务管，不受影响），再等 HTTP 服务关闭：`server.close()` 不断开它们，要等 Node 的请求头超时（默认 60 秒）。
- `handlers.ts`：`handleRequest()` 处理十六种请求，恰好回一条 `result`。它只通过 `Peer`（发送、watch 表、登记工作）接触连接，不依赖 ws。
  - `submit()` 拒绝以 `header-line.ts` 的 `RESERVED_REQUEST_PREFIXES` 开头的 `requestId`。发给 #1（`router/worker.ts` 的 `ROUTER_ID`）的一律用 `whenBusy: "followUp"`，别的对话照客户端给的，省略时 `steer`。
  - `usage()` 直接回 pi-durable 的 `Harness.usage()`（所有对话的 `pi.usage` 之和），只读。
  - `list` 交给 `conversations.ts` 的 `listConversations()`，`tasks` 交给 `tasks.ts` 的 `listTasks()`（带上上下文里的 `now`）；两者回来以后，标题和组头再按 `router/worker.ts` 的 `shownTitle()` 换一遍（#1 写 Router，worker 用 Router 起的标题）。换标题在那次只读提交之后，用 `snapshot()` 读，不在提交里读 worker 的文档。
  - `mcp` 由 `reloadMcp()` 调用后端共用的 `McpServices.reload()`。等待结束后再次检查关停状态，关停期间回 `unavailable`，避免把已清空的连接误报为配置为空。请求只含种类和编号，正常回应只含状态和诊断。
  - `watch()` 负责推送的顺序。
  - `create()` 用 `Conversation.agent()` 读出来源对话的模型，再用 `harness.createConversation()` 建一个无归属的对话。
  - `listModels()` 重新读取配置并附上 `DreamingDoc` 里的整理模型。`setModel()` 把整理模型的请求（选择和关闭）按到达的顺序排队（每个 Harness 一个队），再交给 `applyModel()`；对话模型的请求不排队。`applyModel()` 为两种选择请求重新读取配置、核对模型，聊天模型由 `Conversation.configure({ model })` 修改，整理模型交给 `dreaming/task.ts` 保存。 关闭时直接传 `null`，无需加载厂商配置。
  - `resolveProvider()`、`addProvider()` 用 `providerForUrl()` 认地址；`addProvider()` 检查 `modelIds` 以后交给模型配置的 `add()`。
  - `attachedNotes()` 先确认对话存在，再从 `Memory.attachedNotes()` 取附上记录。
- `conversations.ts`：`listConversations()` 列出对话，在一次只读的 `harness.commit()` 里完成。
  - 用 `scanConversations` 分页读出所有对话，跳过有归属的（记录里有 `owner`：子 agent 的子对话）；每个对话读 `pi.live`（`LiveDoc`）、从前往后第一条用户消息、从后往前第一条消息，再排序。
  - `summarizeConversation()` 读一个对话的摘要和排序用的编号，`/list` 和 `/tasks` 的组头（`tasks.ts`）都用它，再经 `handlers.ts` 一起换标题，所以两处的标题和先后一样。这里的标题只是第一条用户消息的开头。
  - `titleOf()` 把用户消息变成标题；Router 派来的消息先用 `header-line.ts` 的 `withoutDispatchTail()` 去掉末尾的备注和提示。`firstMessageTitle()` 在提交里从前往后找第一条 `pi.user`，交给 `titleOf()`，还没有用户消息时为空字符串：`summarizeConversation()`、没有记着标题的 worker（`router/worker.ts`、`router/cards.ts`、`router/tool.ts`）和看前后文（`memory/history.ts`）都用它。
- `tasks.ts`：`listTasks(harness, now)` 是 `tasks` 请求的处理，在一次只读的 `harness.commit()` 里读出三种还没做完的任务：定时任务用 `schedule/tool.ts` 的 `liveSchedules()`，后台命令用 `background/bash.ts` 的 `runningCommands()`，子 agent 用 `subagent/tool.ts` 的 `activeChildren()`（不给对话编号，查所有对话）。读法都在各自的模块里，工具的列出、上限也用；这里只按所属的对话分组（送信任务归收回答的主对话）、排序，用 `summarizeConversation()` 取组头的标题和先后，`preview()` 把内容、命令、消息合成一行、只留前 `PREVIEW_LIMIT`（200）个字。
- `tga-md.ts`：TGA.md，所有对话共用的用户画像、TGA 的人设和做事规范。
  - `tgaMdPath()` 是 `<数据目录>/TGA.md`。`readTgaMd()` 读文件，严格按 UTF-8 解码（`text-file.ts` 的 `readRawText()`，不合法时抛错，不换成 U+FFFD），去掉 BOM、换行统一成 `\n`；不存在时是空字符串，其他错误照常抛出。`tgaMdSection()` 拼出片段 `tga_md` 的内容（一行说明加全文），只有空白时为 `undefined`。
  - `applyTgaMdEdits()` 不碰文件：没有内容时用 `firstContent()`（一处空 `oldText` 写入全文），有内容时用 `replaceEach()`（按原文精确替换，检查找不到、出现多次、重叠），再检查上限 `TGA_MD_LIMIT`；不符合规则时抛出给模型看的原因。`lineChanges()` 新旧全文按行比较，给结果的 `details`。
  - `createEditTgaMdTool()` 建 `edit_tga_md`：参数说明照抄 pi 的 edit，`prepareArguments` 直接用 pi 的 edit 的（`createEditTool()` 建出来只为借这个函数），说明是 `DESCRIPTION`。调用在工具自己的 Promise 链上排队（`queued()`）：读文件，`applyTgaMdEdits()`，没有变化时不写，检查中止，再用 `restoreFormat()` 恢复原来的 BOM 和换行，交给 `writeAtomically()`。
- `header-line.ts`：后端送进对话的用户消息开头那行的共用部分：前缀 `SCHEDULE_HEADER`（`［定时任务 s`）、`BACKGROUND_HEADER`（`［后台命令 b`）、`SUBAGENT_HEADER`（`［子 agent a`）、结尾 `HEADER_END`（`］`），各自的模块用它们拼开头那行，放进开头那行的文字（出错原因、一段话的开头）经 `headerText()` 合成一行、"］"换成半角、截断；三种编号的写法 `scheduleLabel()`（`s` 加任务编号）、`backgroundLabel()`（`b` 加任务编号）、`subagentLabel()`（`a` 加子对话的编号）；子 agent 写的文字前面那行提示 `SUBAGENT_NOTICE` 也在这里；后端自己送消息时 `requestId` 用的前缀（`SCHEDULE_PREFIX`、`BACKGROUND_PREFIX`、`RELAY_PREFIX`、`RELAY_ANSWER_PREFIX`）列在 `AUTOMATIC_REQUEST_PREFIXES`（整理靠它认出自动消息，回报按前缀写起因）；Router 派活用的 `DISPATCH_PREFIX`（`dispatch:`）放的是开发者的原话，不算自动消息，另列；回报往 Router 写入用的三个前缀也在这里，几样合起来是客户端不能用的 `RESERVED_REQUEST_PREFIXES`；整条 `requestId` 由这里的九个函数生成（`scheduleRequestId()`、`backgroundRequestId()`、`relayRequestId()`、`relayAnswerRequestId()`、`relayReportRequestId()`、`dispatchRequestId()`、`workerFailedRequestId()`、`workerInputRequestId()`、`workerAnswerRequestId()`），别处不自己拼：重启以后靠同一个 `requestId` 认出同一条、不送两遍，写法不能改；派活消息末尾的备注和提示的固定文字（`NOTES_HEAD`、`HINT_START`、`HINT_MIDDLE`、`HINT_END`，加上 `protocol/details.ts` 里 CLI 也用的 `SCOPE_LABEL`、`BACKGROUND_LABEL`）由 `router/dispatch.ts` 拿去拼，`withoutDispatchTail()` 认出并去掉它们（提示行中间是收到的 worker，标题里可能也有书名号，从后往前找 `HINT_MIDDLE`），给自动附上找笔记、对话的索引和记忆整理（`memory/history.ts`）、标题（`conversations.ts` 的 `titleOf()`）用；`dispatchOrigin()` 用同样的认法（`hintEntry()`）从提示行取出原话在 Router 里的条目编号，记忆整理靠它把同一句的候选放进同一批；`withoutHeaderLine()` 认出并去掉第一行和紧跟在下面的提示行，给自动附上找笔记用（`memory/recall.ts` 的 `userText()`）。加新的送来的消息时，开头的前缀、`requestId` 的前缀和生成它的函数都放这里，`HEADERS` 里加上它。
- `storage.ts`：和 pi-durable 的存储打交道时各功能模块共用的东西，只引 pi-durable 和 chord，不引任何功能模块。三个类型：`ReadCommit`（在一次只读提交里读东西，后台用 `Harness.commit`，工具里用 `api.commit`）、`ScanSubmissions`（只借存储的 `scanSubmissions` 读提交记录）、`AbortTask`（取消一个任务，由 `harness.ts` 接上）。`scanAll(fetch)` 翻页读到底，一条一条交出来，调用方用 `for await` 读，中途 `return` 或 `break` 就不再读后面的页；`PAGE_SIZE` 是每页 100 条。`latestUserEntry()` 在一次只读提交里从后往前找正在回答的那条用户消息，`note`、`recall`、`schedule` 都用它。`textOutput()` 是工具结果里给模型的一段文字；`commitAborted` 是任务被要求中止以后的收尾（直接以"被中止"结束），后台的几种任务的定义都写 `abort: commitAborted`。
- `compaction-summary.ts`：`isCompactionSummary()` 认出 pi-durable 的压缩摘要（以一条用户消息的样子出现在请求里，开头是固定的一句英文 `SUMMARY_OPENING`，pi 没有导出，这里留了一份副本）。加时间标记、附上笔记都跳过它。
- `text-file.ts`：给人看、也让人手工改的文本文件（TGA.md、笔记文件）共用的读写细节：`readRawText()` 严格按 UTF-8 读原文（不存在时为 `undefined`），`normalizeText()` 去掉 BOM、换行统一成 `\n`，`restoreFormat()` 写回时恢复原来的 BOM 和换行，`errorCode()` 取错误代号。

**记忆（server/memory/）**

- `notes.ts`：笔记文件的格式，不碰索引、不排队。
  - 纯函数：`parseNoteFile()` 把一个文件解析成按行的几段（认不出的行原样留着；笔记记下原来的行，没改过的照抄回去），`formatNoteFile()` 写回；`withNote()`、`replacingNote()`、`withoutNote()` 加、换、删一条；`noteMeta()`、`noteLine()` 是括号里的说明和给模型看的一行，`scopeLabel()` 是范围的说法；`checkedContent()` 整理和检查内容（合并空白、数字数用 `shared/text.ts`）。
  - 编号：来源行开头的编号；没有来源行（手写的）、来源行改坏了、编号和别的文件重了的，用 `handwrittenId()` 按内容算。解析时传入别的文件已占用的编号（`taken`），所以解析的先后（`byScope()`：global 在前，对话按编号从小到大）决定重复的编号归谁。
  - `NoteFiles`：内存里的笔记文件。`refresh(scopes)` 比较文件的大小和修改时间（`fileStamp()`，纳秒）；有变了的，再把其他笔记文件也比一遍，变了的放进同一轮，按 `byScope()` 的顺序重新读、解析，这一轮的文件旧内容里的编号不算占用（手工把一条笔记剪到另一个文件时，不会和旧内容里的自己撞上编号），返回重新读过的范围；读不了的记一行日志、记下原因，下一次 `refresh()` 不管文件变没变都再读一次（一时的读错误自己恢复），文件和原因都没变时不重复记日志。`state()` 给出一个范围现在的大小、修改时间和笔记，读不了的给不出，调用方就不动它的索引。`file()` 在读不了时抛错，免得在读不了的文件上改写；`find()` 按编号在所有文件里找；`write()` 恢复 BOM 和换行，经 `writeAtomically()` 写入，第一次写时建目录（0o700）。
- `search-index.ts`：全文索引 `memory/index.db`，用 `node:sqlite` 的同步接口。
  - 笔记的向量（B-5b，表结构版本 3）：表 `note_vectors`（编号、算的时候内容的哈希、32 位浮点的向量），模型的名字记在 `meta` 的 `vector_model`。`vectorModel()`、`resetVectors()`（换了模型：清空、记下新名字）、`noteVectors()`（读出全部，字节数不对的跳过）、`putVector()`、`deleteVectors()`；`deleteNote()` 在同一个事务里删掉它的向量。
  - `indexTerms()` 是切词：汉字按相邻两字，去掉带虚字的；其他文字用 `Intl.Segmenter`；去掉 `STOP_WORDS`。`queryTerms()` 去重、最多 `MAX_QUERY_TERMS` 个。改切词规则时把 `TOKENIZER_VERSION` 加一，改表结构时把 `SCHEMA_VERSION` 加一，旧索引在启动时重建。
  - `SearchIndex.open()` 先用 `staleReason()` 只读检查（版本号、切法、ICU 的版本），不能用时删掉文件重建（`createSchema()`）；每次打开都设 `PRAGMA secure_delete`，FTS5 的 secure-delete 在建表时打开。不用 WAL。
  - 表：`notes`（FTS5，`porter unicode61`，只有切好的词参与检索，编号、范围、原文不参与），`note_files`（每个范围的文件索引时的大小和修改时间），`messages`（FTS5，对话消息：`rowid` 是条目编号，切好的词参与检索，对话、谁说的、时间、原文不参与），`history`（每个对话补到了哪个条目、标题），`meta`（切法和 ICU 的版本）。
  - `searchNotes()` 按 BM25 查（`bm25()` 越小越相关，换成越大越相关的分数）；`literalNotes()` 每个关键词一个 `LIKE`，按命中几个排序；范围用 `json_each()` 传进 SQL。写入的方法都在一个事务里做完。
  - 对话消息：`addMessages()` 收一批（已有的条目编号跳过），连同补到的位置和标题（还没有标题时才记）在一个事务里写；`searchMessages()`、`literalMessages()` 和笔记的两种查法一样，范围是 `HistoryFilter`（只搜一个对话、去掉一个对话里从某个条目起的消息）；`historyProgress()`、`historyTitle()` 读补到的位置和标题。
- `recall.ts`：自动附上的数据和文字。
  - `withAttached()` 把附上的笔记拼进一条用户消息（文字消息后面加空行和 `attachedBlock()`，列表在最后加一段文字），`userText()` 取消息的文字去找笔记，定时任务、后台命令、子 agent 送来的消息先用 `withoutHeaderLine()`（`header-line.ts`）去掉开头那行，Router 派活的消息再用 `withoutDispatchTail()` 去掉末尾的备注和提示。`ATTACH_LIMIT`、`ATTACH_HEADER` 是条数上限和那一段开头的说明。
  - `AttachedRecords`：`memory/attached/<对话编号>.jsonl`，第一次用到时读进内存（按消息的时间），认不出的行跳过；`append()` 往文件末尾加一行（上次写到一半、末尾没有换行时先补一个），`purge()` 从所有对话（或者只从一个对话）的记录里去掉一批笔记，改了的文件整份重写，内存里的记录原地换掉，返回改了的记录；读不了、写不了的文件记日志、跳过。`checked()`、`markChecked()` 记这个对话的记录在这个进程里有没有按现有的笔记核对过，读进来时和没清成时是没核对过。
- `history.ts`：对话的原话，读条目都在调用方给的只读提交（`storage.ts` 的 `ReadCommit`）里：后台补索引用 `Harness.commit()`，工具里用 `ToolExecutionApi.commit()`。
  - `messageParts()` 取一条消息的文字，用户消息先用 `withoutDispatchTail()` 去掉 Router 派活的备注和提示；索引、记忆整理、看前后文都经它，所以三处只认开发者的原话。
  - `indexedMessage()` 把一个条目变成要收进索引的消息（`pi.user` 的文字、`pi.assistant` 的 text 块，其他条目和没有文字的不收），`entryTitle()` 取标题（`conversations.ts` 的 `titleOf()`），`latestEntries()` 读出所有 worker 和各自最新的条目编号，跳过有归属的对话（子 agent 的子对话不收进索引）和 Router（根对话 #1，用 pi-durable 的 `ROOT_CONVERSATION_ID` 认，一个常量不必为它引用 Router 的模块）。对话的索引、整理每一轮的范围、首次选整理模型时记下的末尾都按它。`BACKFILL_BATCH` 是补索引时每批读几条。
  - `readStretch()` 是看前后文：读出起点条目（任何对话的都行，包括 Router），在它的对话里往前、往后各找几条用户消息和回答（`nearbyMessages()`，跳过工具结果等），写成给模型看的文字（`messageLines()`，每条最多 `MESSAGE_LIMIT` 字，没有文字的用户消息写"（只有图片）"；对话的标题先在提交里用 `conversations.ts` 的 `firstMessageTitle()` 取，提交之后再交给 `titleFor` 换成显示的标题）；加起来超过 `STRETCH_LIMIT` 字时，从离起点最远的一头少列几条。
  - `snippet()` 是搜对话结果里的原文片段：从第一个命中的词往前留一点，按码点截。
- `memory.ts`：`Memory`，把 `NoteFiles`、`SearchIndex` 和 `AttachedRecords` 合在一起。笔记、附上记录和 TGA.md 的写入共用 `queued()`。整理走 `changeFiles()`，重读文件，更新缓存、索引和附上记录；对话的索引另排一个队（`#historyQueued()`），第一次补可能要一阵子，不挡自动附上和记笔记。
  - `Memory.open()` 建 `memory/`、删掉 `memory/` 和它下面 `conversations/`、`attached/` 里残留的临时文件（`removeLeftoverTempsIn()`）、打开索引，再 `#refresh("all")`。
  - `#refresh()` 先让 `NoteFiles` 跟上磁盘，再把大小和修改时间和索引里记的不同的范围（要的范围，加上 `NoteFiles` 一起重新读过的）整个重建索引（`replaceScope()`）；重建时索引里有、文件里没了的笔记（手工删掉的，挪到别的文件的不算）交给 `#purge()` 从附上记录里清掉。"all" 也包括索引里记着、文件已经没了的范围。每个操作开始前都调用它，只看要用到的范围：记一条只看那一个范围，附上只看全局和本对话，改、删和搜全部范围时看全部。
  - `attach()` 是发请求前的钩子调用的自动附上：在队列里先 `#refresh()` 全局和本对话，再用 `#recordsOf()` 取这个对话的附上记录；有记录的消息照原样附上，最后一条回答之后、没有记录的新消息由 `#attachable()` 找（BM25，去掉上下文里已经附过的，不到第一名一半的不要，最多 `ATTACH_LIMIT` 条），`entryIdsByTime()` 从最新的条目往前找它的条目编号，写一行记录。出错时记日志、原样返回消息。
  - `#recordsOf()` 是 `attach()` 和 `attachedNotes()` 取附上记录的入口：还没核对过的对话，先 `#refresh("all")`，按编号在所有笔记文件里找；找不到、笔记文件又都读得了的，用 `#purge()` 从这个对话的记录里清掉，记成核对过；有笔记文件读不了（`NoteFiles.anyUnreadable()`）或者没清成时，返回去掉这几条的副本，下次再核对。删笔记时没清成的记录、索引重建以后比不出的手工删除，都靠它挡住。
  - `attachedNotes()` 给协议的请求用；`onAttached()` 登记监听者，写了有笔记的记录、`#purge()` 改了记录时由 `#emit()` 通知（网关推送）。
  - `backfill()` 补对话的索引：一次只读提交读出各对话最新的条目编号，和 `historyProgress()` 一样的不扫；要补的每批读 `BACKFILL_BATCH` 条、写进索引，再用 `setImmediate()` 让出事件循环。只收条目自己的对话编号等于这个对话的。`startBackfill()` 在后台补一次，补进了消息时记一行日志；`stopBackground()` 设上 `#closing`，正在补的补完这一批就停，等它停下。`searchHistory()` 先 `backfill()` 再查（BM25，没有结果再按字面），每条带上标题、时间和 `snippet()`；`readHistory()` 交给 `readStretch()`。
  - `addNote()`、`editNote()`、`deleteNote()` 写文件、更新索引，`deleteNote()` 再交给 `#purge()` 从各对话的附上记录里清掉这一条；来源由 `#source()` 从调用方给的 `Writer`（对话、条目、时钟）生成，时间按 `SYSTEM_TIME_ZONE`（`shared/time-parts.ts`）写，`Memory` 不自己取时区。`searchNotes()` 先 BM25，没有结果再按字面。命中的编号回到 `NoteFiles` 里取笔记，读不了的文件里的不返回。
  - 笔记的向量（B-5b）：`startVectors(load)` 在后台拿到向量器（`Vectorizer`），在队列里读出存着的向量（`vectorModel()` 和向量器的名字不同就先 `resetVectors()`）放进内存（`#vectors`：编号 → 内容的哈希和向量），`#refresh("all")` 以后用 `#checkVectors()` 把还没有向量、内容变了的放进待算（`#pendingVectors`），再 `#kickFill()`；加载失败记一行日志，这次运行照关键词。`#fillVectors()` 在后台一条一条补算：在队列里取笔记，在队列外算（向量器自己排队），回到队列里内容没变才存（`#storeVector()`），每条之间 `setImmediate()`。`#kickFill()` 保证同一时间只有一个补算的循环，把它并进 `#vectorWork`；`vectorsIdle()` 等 `#vectorWork` 做完（关闭和测试用）。`stopBackground()` 另外中止加载（`#stop`）、等向量的工作停下，再关掉向量器。
  - 三处用打分（`scoring.ts` 的 `rank()`，候选由 `#ranked()` 从 `NoteFiles` 取、关键词分用 BM25 前 `KEYWORD_CANDIDATES` 条）：`#attachable()` 取 ≥ `ATTACH_MIN_SCORE` 的前 `ATTACH_LIMIT` 条；`searchNotes()` 取分数大于 0 的前 `limit` 条；`addNote()` 先 `#embedNote()` 当场算新笔记的向量，再在全局和写它的对话里取 ≥ `SIMILAR_MIN_SCORE` 的前 `SIMILAR_LIMIT` 条（开头先 `#refresh()` 这两个范围）。`textVector()` 算用户消息和搜索词的向量，没有向量器或出错（记一行日志）时为 `undefined`，这时三处照 B-5 的关键词；后台整理给候选算临时向量也用它（`dreaming/batches.ts`），算出来的不存进笔记索引。`editNote()` 也 `#embedNote()`；`deleteNote()` 和 `#refresh()` 发现的手工删除连同向量一起删。
- `scoring.ts`：打分（B-5b）。`vectorScore()` 把余弦相似度 0.80–0.95 换到 0–1，`keywordScore()` 把 BM25 的分数 b 换成 b ÷ (b + 10)，`rank()` 按 0.7 × 向量分 + 0.3 × 关键词分给候选排序，只要分数大于 0 的。`ATTACH_MIN_SCORE`（0.45）、`SIMILAR_MIN_SCORE`（0.8）、`KEYWORD_CANDIDATES`（50）是常量，不做成配置。
- `tools.ts`：`note`、`recall` 两个工具和片段 `memory` 的文字。`recall` 写搜对话、看前后文的结果时，对话的标题用建工具时传进来的 `shownTitle`（类型 `ShownTitle`；`serve.ts` 接上 `router/worker.ts` 的 `shownTitle()`，经 `tgaExtension()` 传到这里，和 `/list` 一样）：搜对话拿到结果以后每个对话取一次，看前后文把它作为 `TitleFor` 交给 `history.ts` 的 `readStretch()`，在读条目的那次只读提交之后取（提交里不能读 worker 的文档）。标题归 Router 管，`memory/` 不引 `router/`。
  - `createNoteTool(memory)`：参数用 pi-schema 写成一层；按动作检查参数（`NOTE_USAGE`）、整理和检查内容（`checkedContent()`），写入前检查中止；`writerOf()` 在一次只读的 `api.commit()` 里从后往前找最近的 `pi.user` 条目（`storage.ts` 的 `latestUserEntry()`），时钟用 `api.now()`；编号是 `n` 加 `api.taskId`。
  - `createRecallTool(memory, shownTitle)`：三个动作 `search_notes`、`search_history`、`read_history`；只读、`replay: "safe"`、同时执行；`limit`、`before`、`after` 超过 20 按 20。搜对话用 `latestUserEntry()` 找出正在回答的这一问，交给 `HistoryFilter` 的 `cutoff` 去掉；读条目用这次调用的 `api.commit()`。
  - 说明（`NOTE_DESCRIPTION`、`RECALL_DESCRIPTION`）用英文，结果和报错用中文；`details` 给 CLI 的结果行用（`render.ts`）。
- `embedder.ts`：笔记的向量模型（B-5b）。`Vectorizer` 是 `Memory` 用到的向量器（模型的名字、`embed()`、`close()`），`Embedder` 是真实的，测试用假的（`test/fixtures/fake-vectorizer.ts`）。`prepareEmbedder()` 是 `tga serve` 给 `startServer()` 的：`ensureModelFiles()` 以后 `Embedder.load()`，下载了文件时记一行日志。`VECTOR_MODEL` 是模型的名字，含模型文件的版本和笔记的截法。
  - `ensureModelFiles()` 准备数据目录 `models/multilingual-e5-small/` 里的模型文件，`signal` 触发时（后端关闭）中止下载。`MODEL_FILES` 是模型 `model_quantized.onnx` 和分词表 `sentencepiece.bpe.model`，Hugging Face 上的仓库、提交、大小和 sha256 都写死。先删掉残留的临时文件（`removeLeftoverTempsIn()`）；在、而且大小和 sha256 都对的不动，不然用 `fetch` 从 `https://huggingface.co/<仓库>/resolve/<提交>/<路径>` 下载到临时文件，边收边算 sha256，超过 60 秒没收到数据就中止，大小和 sha256 都对了才改名放到位。准备不好就抛错，写明是哪个文件、什么原因。
  - `Embedder.load()` 动态导入 `@sctg/sentencepiece-js`（分词）和 `onnxruntime-node`（推理，1 个线程、图优化全开）：用不到向量时不加载原生库，原生库坏了也只是这里出错。`embed(text, kind)` 加前缀（`query: `、`passage: `）、分词，`modelIds()` 按 XLM-R 的规则换成模型的编号、按 `MAX_TOKENS` 截断（查询 128、笔记 512），推理，`poolAndNormalize()` 求平均再归一化，得到 384 维的向量。请求排一个队，一次算一句，某一句出错只影响它自己；`close()` 等排着的算完再释放推理的会话。
  - 推理在主线程上同步执行，耗时随长度涨，所以查询只取前 128 个词块（DECISIONS 2026-12-11"向量的查询只取前 128 个词块"）。

**记忆整理（server/dreaming/）**

- `state.ts` 的 `DreamingDoc` 是 pi-durable 的 session 文档 `tga.dreaming`，所有对话共用。保存模型引用和按主对话编号分开的阅读进度，以及未完成范围、批次、当前断点、整理笔记序号和档案来源。列表只读快照，未启用时不建文档。
- `setDreamModel()` 在一次 `harness.commit()` 里检查是否首次设置。首次用 `memory/history.ts` 的 `latestEntries()` 分页取各主对话的最后条目编号，再保存模型。每次选模型都在这次提交里扫一遍 `tga.dreaming` 任务，没有还没结束、也没被要求中止的就用传进来的定义（后端装上的那个）创建一份（首次启用，或者原来的任务达到 pi 的重启上限被结束了）。启用期间再选择只更新模型。关闭时清除模型和未处理的待办，递增关闭次数。重新启用时复用后台任务，重新取各对话末尾。
- `dreamingTask()` 返回根对话的后台任务 `tga.dreaming` 的定义。第一次睡到启用时算出的时间，到点用 `schedule/cron.ts` 的 `nextRun()` 算下一次。重启沿用 Harness 的 `resume()`，不另设定时器。到点交给 `run.ts`，落盘、重建索引或追加简报中断时保留原轮编号。写入重试次数记在当前清单上，与下次唤醒时间一起提交。每份清单最多按分钟重试 3 次，其后等次日恢复。
- `harness.ts` 只返回 Harness 和分页查询历史提交的 `scanSubmissions()`。`serve.ts` 用 `dreamingTask()` 建整理任务的定义时，把查询函数、Harness、数据目录和记忆服务交给它（工厂函数，任务醒来时才取，见 `run.ts` 的 `Services`）。不经钩子：钩子只在任务所在对话选用的扩展里找，整理任务挂在 #1 上，#1 只选用 `tga-router`；找任务的定义则是按名字在所有装上的扩展里找。`run.ts` 先把阅读进度和待处理范围一起提交，对失败的原话段和候选批次分别计次，最后在同一次提交里结束本轮并排好下次。
- `source.ts` 用 `latestEntries()` 固定本轮各 worker 的截止点（不含 Router 和子对话），接到上次未处理的范围之后。按提交记录的 `requestId`（前缀在 `header-line.ts` 的 `AUTOMATIC_REQUEST_PREFIXES` 里）和 `entry` 排除自动输入；`handlers.ts` 的 `submit()` 拒绝客户端用这些前缀，所以带这些前缀的一定是后端自己送的。分段读指定范围的条目，复用 `indexedMessage()` 取原话，按系统时区标时间。
- `input.ts` 管提取说明、窗口估算和问答分段。`extract.ts` 按指定范围提取，用 pi-schema 和本段编号校验候选，返回带来源的结果、成功和失败范围及每次响应的用量。`source.ts` 的 `originals()` 除了发给模型的原话（`Original`），另交回派来的消息各自来自 Router 的哪一句（`Originals.origins`，用 `memory/history.ts` 的 `dispatchOriginOf()`，底下是 `header-line.ts` 的 `dispatchOrigin()`）；`extract.ts` 的 `originsOf()` 按候选引用的条目对上，写进 `Candidate.origins`，不进模型的材料。
- `request.ts` 供两阶段共用。用 `completeSimple()` 单独请求指定模型，收集每次用量，处理临时故障、截断和一次格式纠正。只解析正常结束的 JSON 回答，允许外包单个完整代码块。厂商未能返回响应时保留一次用量缺失记录，关停中断交还给任务恢复。 每次请求前核对本轮开始时的关闭次数，`run.ts` 保存写入清单时再核对一次，防止关闭后重开的旧请求写入。
- `batches.ts` 用 `Memory.textVector()` 算临时笔记向量，在内存里用 `SearchIndex` 算关键词分，复用 `rank()` 分批；`families()` 把 `origins` 有交集的候选连成一组（并查集，引用了几句的把这几句的连在一起）：和第一条同一组的排在打分前面，补空位时同组的整组一起放，放不下就整组留到后面。每批调用 `Memory.similarNotes()` 查全局和来源对话，保留命中关系，按旧编号去重；这两个范围里有笔记文件读不了时它抛错，`plan.ts` 按读取失败停下这一轮。临时集合不进正式索引。
- `plan.ts` 的 `planChanges()` 按批返回方案、改前材料和用量。取下一批才重读档案和笔记。模型等待期间不占笔记队列。`validate.ts` 校验整批操作、来源和范围，复用 `notes.ts` 的 `checkedContent()` 和 `tga-md.ts` 的 `applyTgaMdEdits()`，在内存里核对用户一节和其余正文的边界。
- `write.ts` 用用户一节的行摘要重新定位来源，按修改区间分开原文和插入内容，展开修改依据，分配递增的 `d` 编号，生成要替换的片段和文件前后摘要。通过共享队列核对最新内容，先写目标再移除原件。整批因冲突放弃时，`run.ts` 用 `profileWritten()` 看档案那一步是不是已经写成、之后没再改过，是就保留这段文字的来源和档案的计数。`report.ts` 累计用量，按轮编号核对最后一行并追加简报。

**定时任务（server/schedule/）**

- `cron.ts`：时间，只用调用方传进来的时刻（Harness 的时钟），不读 `Date.now()`。
  - `parseCron()` 按空白拆开、先查是不是正好 5 段（croner 的 5 段模式也接受 `@daily`），再建一个只用来算时间的 croner `Cron`（不传回调，不挂定时器；`mode: "5-part"`，按给定时区）；写错时抛错，写明错在哪，附上 `CRON_USAGE`。
  - `checkCron()` 建定时任务时用：整理好的写法和以后的前几次，一次都没有时抛错（以后不会再响）。`nextRun()` 是周期的定时任务送出以后算下一次。都严格晚于给定时刻。
  - `lateText()` 写晚了多少，不到 1 分钟时为 `undefined`。时间写成 `2026-12-12 周六 09:00` 用的是 `shared/time-parts.ts` 的 `dateTimeText()`。
- `task.ts`：定时任务的定义 `scheduleTask(timeZone)`，种类 `SCHEDULE_KIND`（`tga.schedule`），版本 1；输入是 `ScheduleInput`，checkpoint 是 `wait` 或 `deliver` 加这一次的原定时间 `due`。
  - `wait`：`sleepUntil(firstDue)`，醒来进 `deliver`。
  - `deliver()`：`runtime.conversation()` 拿到要送到的对话（不在时 `runtime.report()` 记一行，以失败结束）；周期的先用 `nextRun()` 从"现在"和 `due` 中晚的那个往后算下一次；再在一次 `runtime.commit()` 里先 `handle.submit()` 一条 input（`whenBusy: "followUp"`，`requestId` 是 `schedule:<任务编号>:<due>`，文字由 `deliveryText()` 拼），然后返回睡眠或完成，和送消息一起写入。pi-durable 要求送消息排在这次提交的第一次表写入之前。
  - `abort`：直接以 aborted 结束。
  - `scheduleLabel()` 是编号的写法（`s` 加任务编号）。
  - 开头那行的前缀和结尾来自 `header-line.ts`：`deliveryText()` 用它们拼，`withoutHeaderLine()` 用它们认出并去掉第一行（子 agent 的连同下面的提示行）。改开头那行的写法时两边一起变。
- `tool.ts`：`createScheduleTool(task, timeZone, abortTask)` 建 `schedule`：参数用 pi-schema 写成一层；按顺序执行，不声明可以重跑；说明 `SCHEDULE_DESCRIPTION` 用英文，结果和报错用中文，`details` 给 CLI 用。
  - `create()`：检查内容（`checkedScheduleContent()`）、`checkCron()`，`latestUserEntry()`（`storage.ts`）找出正在回答的消息，再在一次 `api.commit()` 里数还在等的（上限 `SCHEDULE_LIMIT`）、检查中止、`tx.createTask()` 建属于对话（`ownership: { kind: "conversation" }`）的后台任务（`background: true`）；在工具里建，pi-durable 不给它加 `abandonOnRestart`。
  - `list()`：`liveSchedules()`（导出，`/tasks` 也用）在一次只读的 `api.commit()` 里用 `tx.scanTasks({ kind, abortRequested: false })` 分页扫，`liveSchedule()` 去掉终态和结束途中的，在提交里复制出要用的字段（提交结束以后不能再读记录里的对象）。
  - `cancel()`：在一次只读提交里用 `tx.task()` 读出记录，是还在等的定时任务才交给 `abortTask`（`Harness.abortTask()`，由 `harness.ts` 接上）；它返回 `terminal`（查过以后、取消之前恰好响完）时同样报找不到。

**后台命令（server/background/）**

- `command.ts`：后台命令的任务 `backgroundTask(timeZone)`，种类 `BACKGROUND_KIND`（`tga.bg-command`），版本 1；输入是 `BackgroundInput`（送回的对话、命令、时限、建的时间），checkpoint 是 `start`、`check`、`report`（带结局 `BackgroundOutcome`：跑完了、超时、被打断、没能跑起来）。
  - 文件放在 `backgroundDir(place)`：容器模式 `/tmp/tga-bg`，本机模式是系统临时文件夹里的 `tga-bg-<数据目录路径的哈希前 8 位>`；`backgroundFiles()` 按编号算出 `.sh`、`.log`、`.pid`、`.exit`，`stopCommand()` 是 `kill -- -$(cat <.pid>)`，`wrapperScript()` 是包装脚本（删 7 天前的文件、记进程号、输出进日志、写退出码）。两处的路径都经 `shellQuote()`：照 Python 标准库 `shlex.quote` 的规则，只有安全字符时原样写，否则用单引号包起来（本机模式下系统临时文件夹的路径可能带空格）。
  - `start()`：先用 `clearStaleExit()` 删掉同名的旧 `.exit`（tga.db 换回备份以后编号会重用；删不掉就按"没能跑起来"收尾，不起命令），再 `runtime.commit()` 下一步是 `check`，然后 `run()`：经 `runtime.env()`（`WorkspaceEnv`）写 `.sh`、执行包装脚本，超时交给执行命令的 `timeout`；结局提交进 `report`。阶段的 context 被中止（Harness 关闭）时直接抛出，不提交，重开以后从 `check` 接着做（pi-durable spec 5.2）。
  - `check()`：只读 `.exit`，是整数就是"跑完了"（不知道用了多久），不然是"被打断了"。不起命令。
  - `report()`：删掉 `.pid`，`readTail()` 按位置只读日志最后 `TAIL_BYTES` 个字节（跳过被截开的那个字），`outputTail()` 去掉控制字符、留最后 `TAIL_LIMIT` 个字；`reportText()` 拼消息，在一次 `runtime.commit()` 里 `handle.submit()`（`whenBusy: "steer"`，`requestId` 是 `bg-command:<任务编号>`）并结束。要送到的对话不在时 `runtime.report()` 记一行，以失败结束。
  - 写法：`commandLine()`（合成一行、最多 200 个字）；编号用 `header-line.ts` 的 `backgroundLabel()`，用时用 `shared/time-parts.ts` 的 `durationText()`。开头那行的前缀来自 `header-line.ts`。
- `bash.ts`：bash 的改装 `bashWrap({ background, task })`（`extension.ts` 装上）。按顺序执行；`background` 为假时参数和说明只改超时那一句，为真时多 `run_in_background` 和一段说明 `BACKGROUND_NOTE`。
  - `bashPlan()` 决定前台还是后台、时限多少（纯函数，测试直接测）。前台交给 pi 的 bash；pi 的 bash 超时抛出"Command timed out after N seconds"时，`background` 为真就在说明后面加一句用 `run_in_background` 重新跑。
  - 子对话里（`inSubagent()`：`api.env` 是带着 `main` 的 `WorkspaceEnv`）没有后台：设了 `run_in_background` 抛出 `SUBAGENT_NO_BACKGROUND`，其余按 `background` 为假交给 `bashPlan()`（超过 600 秒按 600 秒），超时也不加那一句。
  - `startBackground()`：在一次 `api.commit()` 里先用 `runningCommands()`（导出，`/tasks` 也用；带着起它的对话、时限和建的时间，按编号排）按状态（`running`、`pending`）扫出还在跑的后台命令，满 `BACKGROUND_LIMIT` 条时抛出 `limitText()`（不排队），再 `tx.createTask()` 建属于对话、标成后台的任务；结果写编号、时限、日志路径和停止命令，`details` 给 CLI。

**子 agent（server/subagent/、server/relay.ts）**

- `relay.ts`：送信部件，任务 `relayTask(format)`，种类 `RELAY_KIND`（`tga.relay`），版本 1。"往一个对话送一条消息、等这一条的回答、送回另一个对话"，子 agent 用它，阶段 C 的 Router 复用；送回的消息怎么写由调用方给（`RelayFormat`）。输入 `RelayInput`：送去的对话 `target`、收回答的对话 `replyTo`、消息、建的时间和截止时间。checkpoint 是 `deliver`，或 `report` 带结局 `RelayOutcome`（回答的条目编号、超时和最后说的话、出错原因）。
  - `deliver()`：`runtime.conversation(target)` 的 `submit()`（不在提交里，`whenBusy: "steer"`，`requestId` 是 `relay:<任务编号>`；重跑时 pi-durable 认出同一条，返回原来的回执），`waitUntil()` 让回执的 `wait()` 和 `runtime.setTimer()`（剩下的时间按存着的截止时间算，Harness 的时钟）赛跑。到点时 `handle.abort()` 停下送去的对话，再看回执，恰好答完的照回答，否则 `lastText()` 在只读提交里读这条消息的条目之后最后一段有文字的回答。回执 `unanswered` 的原因是 `aborted`（被别人停下、撤回）时以 completed 结束，不送回；别的原因由 `unansweredText()` 写成中文。阶段被中止（后端关闭）时 `wait()` 抛出，阶段跟着抛出，重开以后从头重跑。
  - `report()`：在一次 `runtime.commit()` 里先读（被回答时用 `tx.entry()` 读回答条目，`assistantText()` 取文字：任务的 `runtime.entry()` 只读得到任务所在对话的条目，表的读又要排在 `submit` 之前），再 `handle.submit()` 往 `replyTo` 送 `format()` 写好的消息（`whenBusy: "steer"`；`requestId` 被回答时是 `relay-answer:<回答的条目编号>`，同一个回答只送一次，其余是 `relay:<任务编号>:report`），返回 completed。要送回的对话不在时 `runtime.report()` 记一行，以失败结束。
  - 只读的 `runtime.commit()` 回调不返回值：任务的 commit 把回调的返回值当成任务的新状态（B-7 第 1 步踩过），读到的用变量带出来。
- `subagent/child.ts`：子对话。
  - 文档 `SubagentDoc`（`tga.subagent`，对话范围、只留最新、分叉时不带）：`{ parent: 主对话的编号 }`。
  - 锚任务 `anchorTask`（`tga.subagent-anchor`）：建好马上以 completed 结束；子对话归它，所以主对话的 Esc、空闲等待碰不到子对话（pi-durable 示例 22）。
  - `subagentEnv(env)`：交给 Harness 的异步执行环境工厂，用 `EnvTarget.read.snapshot()` 读对话上的 `SubagentDoc`，按对话编号缓存（`Map`，没有文档的记 `null`；文档和子对话在同一次提交里建好、之后不变），再交给 `Execution.env({ conversationId, parent })`。
- `subagent/text.ts`：不碰后端的部分（编号用 `header-line.ts` 的 `subagentLabel()`，也是工作文件夹的名字）。`previewOf()`（`header-line.ts` 的 `headerText()`：合成一行、最多 30 个字，"］"换成半角）、`subagentReport()`（送回主对话的三种消息，子 agent 写的文字前面加 `SUBAGENT_NOTICE`，正文最多 `ANSWER_LIMIT` 字，交给 `relayTask()` 作写法）、`subagentInstructions()`（子 agent 的说明，派的时候写进子对话的 `instructions`）。开头那行的前缀来自 `header-line.ts`。
- `subagent/tool.ts`：`createSubagentTool(relay)` 建 `subagent`：参数用 pi-schema 写成一层；按顺序执行，不声明可以重跑；说明 `SUBAGENT_DESCRIPTION` 用英文，结果和报错用中文，`details` 给 CLI 用。
  - `activeChildren()`：在提交里按状态（`pending`、`running`）扫这个对话的 `tga.relay` 任务（不给对话编号时扫所有对话的，`/tasks` 用），按送去的子对话合并、取最早送出的那条，就是在干活的子 agent；要排在这次提交的第一次写之前（pi-durable 不许写了以后再读表，`ReadAfterWrite`）。满 `SUBAGENT_LIMIT` 个时抛出 `limitText()`。
  - `spawn()`：一次 `api.commit()` 里先数，再 `tx.createTask(anchorTask)`、`tx.createConversation({ ownership: { kind: "task", taskId } })`（pi-durable 复制主对话已存的模型）、`configure()` 去掉 `REMOVED_TOOLS`（从 `api.registry` 按名字取出注册的工具）并写 `instructions`、`tx.doc(SubagentDoc)` 写 `parent`，最后 `tx.createTask(relay)`。锚任务和送信任务都属于主对话（`ownership: { kind: "conversation" }`）、标成后台。
  - `send()`：`ownChild()` 用 `api.snapshot(SubagentDoc)` 确认是这个对话派出的，在一次提交里先数（发给已经在干活的不算新的一个），再建送信任务。
  - `stop()`：`ownChild()` 以后，`api.snapshot(LiveDoc)` 看子对话在不在回答、`activeChildren()` 看有没有发给它的消息还没结果；都没有时不停，有时 `api.conversation(child).abort()`。
- 子对话里的 bash 没有后台（`background/bash.ts`），子对话的工作文件夹在主对话的文件夹里（`execution-env.ts`），片段 `environment` 多写一句上一级（`extension.ts`），`/list` 和对话的索引跳过有归属的对话（`conversations.ts`、`memory/history.ts`）。

**Router（server/router/）**

C-1 的 Router 层，C-2 加上压缩的摘要（规格 3.21；CLI 的显示见 `cli/ui/render.ts`，`/list` 的标题见 `handlers.ts`）。

- `worker.ts`：worker 的身份和标题。
  - `ROUTER_ID` 是根对话 #1。`isWorker()`：除 #1 以外记录里没有 `owner` 的对话。`workerLabel()` 写 `#12《车险》`，没有标题时只写 `#12`。
  - 文档 `WorkerDoc`（`tga.worker`，对话范围、只留最新、分叉时不带）：`{ title }`，Router 新建 worker 时写，`send` 改名时改。`RouterDoc`（`tga.router`，在 #1 上）：`{ daily }`，《日常》的编号。
  - `storedTitle()` 用 `DocumentReader.snapshot()` 读 `tga.worker`，不在提交里读：提交里的 `tx.doc()` 遇到没有的文档会建一个，读一次标题就给 `/new` 建的 worker 写了一份空文档。没有记着标题时用 `conversations.ts` 的 `firstMessageTitle()`。
  - `shownTitle()`：`/list` 和 `/tasks` 组头上的标题，#1 是 `ROUTER_TITLE`（"Router"），有 `tga.worker` 标题的用它，其余用传进来的第一条用户消息的开头。放在这里而不是 `conversations.ts`：`conversations.ts` 要是引用这里，两个模块就互相引用了（这里用它的 `firstMessageTitle()`）。
  - `ensureDaily()`：一次 `harness.commit()` 里读 `RouterDoc`，没有编号就建没有归属的对话、`configure()` 设模型、写标题、记编号，后端在中间退出也不会建出两个。`dailyId()` 用 `snapshot()` 读这个编号，给卡片的标记和工具的检查用。
  - `taskTitle()`：派活任务、回报任务在任务里读标题：先 `snapshot()`，没有时开一次只读的 `runtime.commit()`（回调不返回值）取第一条用户消息。
- `prompt.ts`：`ROUTER_PROMPT`（片段 `router` 的全文）、`WORKER_TOOL_DESCRIPTION`（工具说明，英文）。`readRouterMd()` 用 `text-file.ts` 的 `readRawText()`、`normalizeText()`，读法和 `readTgaMd()` 一样，不存在时是空字符串；`routerMdSection()` 拼片段 `router_md`，只有空白时为 `undefined`。
- `dispatch.ts`：派活。
  - `carriedMessages()` 在 Router 的一次提交里读要带的话：`LiveDoc` 的 `run.first` 往后的 `pi.user`（拿不到时用 `latestUserMessage()` 取最近的一条），前面的话不带。只读，要排在这次提交的第一次写之前。
  - `dispatchContent()` 拼放进 worker 的消息：全是文字时拼成一段，有图片时拼成内容列表；备注和提示行用 `header-line.ts` 里的固定文字拼，提示行写上收到的 worker（`Recipient`，用 `workerLabel()`），所以 `create()` 在建好对话以后才拼（纯函数，不读表），认的一边（`withoutDispatchTail()`）也在那里，改写法时两边一起变。
  - 派活任务 `dispatchTask`（`tga.dispatch`，版本 1），输入 `{ target, content }`，只有一个阶段 `deliver`：`runtime.conversation(target)` 的 `submit()`（不在提交里，`whenBusy: "steer"`，`requestId` 是 `dispatch:<任务编号>`，重跑时 pi-durable 认出同一条、返回原来的回执），`wait()` 等回执被结算。回执没答成、原因又不是 `aborted` 时，在结束任务的同一次 `runtime.commit()` 里往 #1 写一条 `report.ts` 的 `failedEntry()`（`requestId` 是 `worker-failed:dispatch:<任务编号>`），标题在提交外用 `taskTitle()` 读。对话不在时 `runtime.report()` 记一行；`abort` 以 aborted 结束。照送信任务（`relay.ts`）的写法，但没有截止时间、不送回回答。
- `cards.ts`：卡片。
  - `readStatuses()`：一次只读提交（`readRows()`）里扫出所有 worker，读各自的 `LiveDoc`、`InboxDoc`、最近的回答（`latestAnswer()`，从新到旧最多 `ANSWER_PAGES` 页）和后台的活（`liveSchedules()`、`runningCommands()`、`activeChildren()`，和 `/tasks` 同一套）。`pi.live`、`pi.inbox` 是每个对话建好时就有的，用 `tx.doc()` 读不会新建。标题在提交外用 `storedTitle()` 读，没有的再开一次只读提交取第一条用户消息；《日常》的编号用 `dailyId()` 读，给它那一段标上 `daily`。
  - `statusLine()`、`answerLines()`、`cardText()` 写文字，纯函数，测试直接测；`list` 也用 `statusLine()`。第一行由 `cardHead()` 按 worker 的个数写（C-2）。带 `daily` 的一段在标题后面加 `DAILY_MARK`。没答成的原因用 `relay.ts` 的 `unansweredText()`，回答的文字用它的 `assistantText()`。
  - `CardRecords` 是 `router/cards.jsonl`，照 `memory/recall.ts` 的 `AttachedRecords`：第一次用到时读进内存（按消息的时间），认不出的行跳过；之后只往末尾加行，加行排成一队。
  - `Cards.attach()` 是 Router 的 `beforeRequest` 钩子调用的：最后一条用户消息（`compaction-summary.ts` 认出的压缩摘要不算）有留底就照原样附上，没有就 `readStatuses()` 现拼、留底再附上。读 tga.db 用 `harness.commit()`（钩子的 `HookApi` 没有提交），读文档用 `HookApi.snapshot()`。
- `tool.ts`：`createWorkerTool(timeZone)` 建 `worker`：参数用 pi-schema 写成一层，`prepareArguments` 把数字的 `id` 转成文字；标题和两栏备注先经 `collapseSpaces()`，换行不能留在里面（它们要拼进派活消息末尾按行认的那几行）；按顺序执行，不声明可以重跑；结果和出错用中文，`details` 给 CLI 的调用行用（`cli/ui/render.ts` 的 `workerArgument()`）。
  - `create()`、`send()`：先在提交外检查参数（标题是"日常"时 `checkDailyTitle()` 用 `dailyId()` 读《日常》的编号，不是给它自己的就出错）、读 Router 的模型（`api.agent()`）和标题（`storedTitle()`），再在一次 `api.commit()` 里先读（`checkedTitle()`、`carriedMessages()`）、后写（建对话、`configure()`、`WorkerDoc`、`tx.createTask(dispatchTask)`，属于 #1、标成后台）。消息由派活任务放：一次提交只能放一条消息，而且要排在第一次写表之前（阶段文档 9.1）。
  - `stop()`：在只读提交里读 `LiveDoc`、`InboxDoc` 判断忙不忙，忙时 `api.conversation(id).abort()`。`list()` 用 `readStatuses()` 和 `statusLine()`，前面加一行总数（C-2）。
- `compaction.ts`：Router 压缩时的摘要（C-2）。`summaryRecord()` 把要压掉的条目写成一行一条的记录（纯函数，测试直接测）；`routerSummary()` 是 `beforeCompact` 钩子调用的：先按 `tga-router.summary.<保留的第一条>` 读这次压缩任务的 `HookApi.memo()`，没有时用 `HookApi.snapshot(AgentDoc)` 里 Router 的模型、`api.models.completeSimple()` 请求一次（`SUMMARY_SYSTEM`、`SUMMARY_INSTRUCTIONS`；`retryAssistantCall()` 加 pi-durable 的默认重试设置，和 `dreaming/request.ts` 一样），写进 memo、记日志再交出 `{ summary }`；写不成时抛错，pi-durable 报告 `extension_error`、用内置的摘要。钩子不能提交，所以用量只记日志。上一次的摘要用 `compaction-summary.ts` 的 `SUMMARY_OPENING` 去掉英文开头。
- `extension.ts`：`routerExtension({ dataDir, log, now, harness })` 生成扩展 `tga-router`：片段 `router`、`router_md`，工具 `worker`，任务 `dispatchTask`，`GenerationTask` 的 `beforeRequest` 钩子先 `Cards.attach()`、再用 `extension.ts` 的 `stampMessage()` 加时间标记；`CompactionTask` 的 `beforeCompact` 钩子交给 `compaction.ts` 的 `routerSummary()`。`harness` 是函数：扩展在 Harness 打开之前装，卡片用到时才取。
- `report.ts`：回报。`reportExtension(scan)` 生成扩展 `tga-report`（在默认选用里，Router 不选用）：回报任务 `reportTask(scan)`（`tga.worker-report`，版本 1）和 `GenerationTask` 的 `afterRun` 钩子。
  - 钩子在 #1 和子对话（`api.snapshot(SubagentDoc)` 有 `parent`）上什么都不做，别的对话要求一个回报任务，输入是 pi-durable 给的这一轮的 `{ first, answer, last }`（`runEndTask()`；任务做完之前对话算忙）。
  - 回报任务只有一个阶段 `report`：`runtime.entries()` 读这一轮的条目，找出 `pi.user` 和回答；`scan()`（存储的 `scanSubmissions`，`storage.ts` 的 `ScanSubmissions`）从新到旧扫这个对话的提交记录，对上这几条用户消息的 `requestId`，都对上就停；`causeOf()` 按前缀认起因，`causeLabel()` 从消息开头那行取编号（`s5200` 这类）；`taskTitle()` 读标题。然后按顺序每条一次 `runtime.commit()`：先在提交里 `submit(tx, { type: "write", … })` 往 #1 写，最后一条和结束任务在同一次提交里。
  - 写法：`answerMarker()`、`inputMarker()`、`failedMarker()` 是给 Router 的模型看的那一行，`failedEntry()` 给派活任务用，`clippedAnswer()` 截到 `TEXT_LIMIT`（2 万字）。都导出给测试用。

**skill（server/skills/）**

- `catalog.ts`：skill 的目录，只读不写。
  - `skillsDir()` 是 `<数据目录>/workspace/skills`，后端读的就是它（容器模式下也是：服务器上它就是容器里的 `/workspace/skills`）。
  - `parseSkill(folder, head, complete)` 不碰文件：`frontmatterBytes()` 按字节找开头那段（BOM、第一行 `---`、下一个只有 `---` 的行；`complete` 为假时没读完的最后一行不算），严格按 UTF-8 解码、`text-file.ts` 的 `toLf()` 统一换行，用 `yaml` 的 `parse()`（`logLevel: "error"`，警告不打印）；`YAMLParseError` 的 `linePos` 换算成 SKILL.md 里的行号。`description` 和 `name` 用 `fieldText()` 合成一行、按码点截到 `MAX_DESCRIPTION`、`MAX_NAME`；名字的问题由 `nameWarnings()` 写成警告。结果是 `FolderResult`：加载上的（带警告）或没加载上的原因，原因是固定的几种加行号，不带文件内容。
  - `Skills`：整个后端一个，`startServer()` 建。`catalog()` 先 `lstat` 一下 `skills/`，是链接就抛错，再用 `readdir` 列出它（不存在时是空的，别的错误抛出），按 `byCodePoint()` 排序，跳过 `.` 开头的和文件，链接直接算没加载上；每个文件夹 `#folder()` 先 `lstat` 它的 SKILL.md，样子（`stampOf()`：修改时间、改属性的时间、大小、inode）和缓存里的一样就用缓存，否则 `readSkill()`（打不开、读不了时抛错，`#folder()` 写成没加载上、不记进缓存，下次再试）：带 `O_NOFOLLOW` 和 `O_NONBLOCK` 打开（Linux 上有这两个标志；Windows 上只靠前面的 `lstat`），`fstat` 确认是普通文件，只读前 `HEAD_BYTES`（64 KiB）交给 `parseSkill()`。不在了的文件夹从缓存和日志记录里去掉。`#report()` 在某个文件夹该记的那行（`logLine()`）第一次出现或者变了时交给日志，好了就忘掉，再坏再记。
  - `skillsSection(catalog, root)` 拼出片段 `skills` 的全文：开头的说明（`lead()`），"现在有这些 skill："每本两行或者"现在还没有 skill。"，有没加载上的时最后一段。`root` 是模型看到的 skill 文件夹的路径，由 `extension.ts` 按执行环境给。说明里直接写着两个内置 skill 的名字，不从 `builtin.ts` 引：那边要用这里的 `skillsDir()`，两边互相引用不好（测试核对两处一致）。
- `builtin.ts`：内置的 skill。`BUILTIN_SKILLS` 是两个名字，`BUILTIN_DIR` 是仓库里放它们的 `builtin/`（按 `import.meta.url` 算，跑的就是源码，没有构建步骤）。`writeBuiltinSkills(dataDir, log)` 对每个先看 skill 文件夹本身是不是链接（是就不写，当出错处理），再 `rm`（`recursive`、`force`：Node 用 `lstat` 判断，是链接只删链接，文件夹里的链接也不跟随），再 `cp` 一份（没有 skill 文件夹时 `cp` 建好上层目录）；出错时记一行日志，接着写下一个。
- `builtin/<名字>/SKILL.md`：两本手册的原文，中文。改它们就是改内置 skill，下次启动生效。

**配置的 MCP 工具（server/mcp/）**

- `config.ts` 的 `readMcpConfig()` 读取后端数据目录下可选的 `mcp.json`，用 pi-schema 校验整份配置，再检查服务名、HTTP 地址、请求头以及 stdio 的命令、参数和环境变量。配置有误时不变更已有服务，也不启动新服务。文件留在工作文件夹之外，容器不挂载它。
- `connect.ts` 的 `connectWithin()` 为各 MCP 连接和内置 Exa 搜索共用。超时覆盖初始化请求和紧接着的通知。两者用同一个 `isConnectionFailure()` 判断连接是否失效，重发策略各自决定。
- `stdio.ts` 的 `stdioTransport()` 复用 pi-mcp 的 `StdioTransport`，关闭环境变量继承并单独接收标准错误。本机只带基础环境和该服务的 `env`。容器模式下，宿主机只启动 podman，保留它需要的 `XDG_RUNTIME_DIR`。`SandboxTransport.start()` 先往容器的标准输入写一行启动消息，再由 pi-mcp 发起握手。服务的命令、参数和环境变量都不拼进 podman 的命令行。
- `sandbox-stdio.mjs` 由后端读取，用容器镜像自带的 Node 在容器内执行，不需要额外挂载。它读走第一行，在新进程组里启动服务，后续输入按字节转发，标准输出和标准错误各走自己的管道。只结束宿主机上的 podman 会留下忽略输入关闭的服务，所以容器内也要清理。标准输入关闭后等 200 毫秒发 SIGTERM，到 400 毫秒仍未退出就发 SIGKILL。进程自行退出时也清理同组的子进程。
- `services.ts` 的 `McpServices` 由整个后端共用。启动和 `/mcp` 经同一个 `reload()` 排队，读文件也在队列内。按服务名和配置内容复用正常连接并重新取清单，新增、修改和已断线的服务各建一个 `McpClient`。有效配置里已删除或修改的服务在等待外部响应前就撤权。HTTP 用禁止跳转的 `StreamableHttpTransport`，stdio 由 `stdio.ts` 建立连接。握手、跨页的 `listTools()`、单次调用及底层 HTTP 请求分别限时。每个服务发现完成后，按配置顺序合并已就绪的工具，检查名称冲突，再用注册表的 `install()` 整体替换 `tga-mcp`。连接关闭时撤下该服务的工具，保留诊断供 CLI 查看。
  - `#invoke()` 在调用前核对服务对象和当前工具原名，再给这个连接的在途调用计数。`#retire()` 立即停接新请求，计数归零后才关闭旧连接。关后端时不再接收晚到的清单，同时关闭正在建立、使用和等调用收尾的连接。`ServiceClient.close()` 让握手失败、超时和关停共用同一个清理过程，均等进程退出。
- `tools.ts` 的 `mcpTools()` 按原名和 `enabledTools` 筛选工具。模型名称需要转换时附上服务和工具原名的摘要。按原名返回工具映射，工具经所属服务的调用函数执行，不拆模型名称。由 pi-durable 校验参数，同轮按顺序执行，沿用默认的不可重放策略。`callTool()` 接收中止信号，`toLlmContent()` 转换结果，另存一行 `details.mcpPreview` 供 CLI 显示。`mcpFailure()` 仅返回错误类别、HTTP 状态或协议错误码。

**网页工具（server/web/）**

- `address.ts`：`isBlockedAddress()` 是真实的地址规则，用 `net.BlockList` 存要拦的网段；`checkUrl()` 是网址规则，最初的网址和每次重定向后的网址都用它，返回去掉 `#` 的网址。`AddressRule` 是地址规则的类型，测试换成放行 127.0.0.1 的版本。
- `download.ts`：受检查的下载。只用 `node:http`、`node:https`：Node 自带的 fetch 不能指定 DNS 解析函数。
  - `createDownloader()` 建只给网页工具用的 http、https 连接池（不开 keep-alive）。池里每个连接建立时经过 `lookup`：用 `Resolver` 解析出全部地址，有一个被拦就拒绝这次连接。网址里直接写的 IP 不经过 `lookup`，已在 `checkUrl()` 里查过。
  - `get()` 跟随重定向（`redirectTarget()` 重新检查网址，出错说明只写目标的主机名，不带 `Location` 的原文），整体超时用 `AbortSignal.timeout()` 和开发者的中止信号合起来；`readBody()` 解压、限制 5 MB。失败一律抛 `DownloadError`，`fallback` 表示能不能改用 Jina。
  - `decodeText()` 按 BOM、响应头、`<meta>` 的顺序找字符集（BOM 最先，和浏览器一致），用 `TextDecoder` 解码。
- `extract.ts`：`extractArticle()` 用 linkedom 解析 HTML，插入或补全 `<base>`，交给 Readability 找正文，再用 Turndown 转成 Markdown。`parseDocument()` 先看有没有根元素、再读 body：没有根元素（空页面、只有注释等，这时读 body 会抛错）或 body 是空的页面，包上 `<body>` 再解析一次。Turndown 的实例和规则在模块里建一次。它在提取正文的线程里运行，主线程不加载它。
- `extract-thread.ts`：提取正文的线程入口。`web-fetch.ts` 的线程池在单独的线程里加载它，默认导出的函数对每个任务调用一次 `extractArticle()`；结果和抛出的异常经结构化克隆传回主线程。`ExtractTask` 是交给线程的任务（解码后的 HTML 和最终网址）。
- `web-fetch.ts`：`createWebFetchTool(options, log)` 建 web_fetch。下载器在这里建一次，所有对话共用。
  - `readPage()` 先自己下载、按内容类型处理（`handle()`），需要时改用 Jina（`readWithJina()`，走同一个下载器）；`finish()` 写结果开头几行（标题用 `shared/text.ts` 的 `clip()` 截到 200 个字符），用 `truncate()` 截断，全文经这次调用的执行环境（`api.env.writeFile()`）写进工作文件夹。
  - 正文提取的线程池（piscina）整个模块一个，`extractInThread()` 第一次调用时才建：一开始没有线程，最多 2 个，空闲 30 秒的线程退出。空闲的线程不拖住进程退出，所以后端关闭时不用专门关它；正在提取的线程，在 Harness 关闭、中止正在执行的工具时随之结束。
  - 提取正文经过 `extractOrNothing()`：把开发者的中止信号和 10 秒的超时合起来交给 piscina，触发时 piscina 结束正在执行的线程（排队中的移出队列）。开发者中止时抛"已中止"；超时或出错都当作没有提取到正文、改用 Jina，交给 `log` 记一行（写任务编号，不写网址）。`log` 由 `startServer()` 经 `WebTools` 传进来。
  - `WebFetchOptions` 是只给测试用的参数：地址规则、DNS 解析、Jina 的地址、下载超时、提取超时、换掉线程里执行的文件。
- `web-search.ts`：
  - `ExaConnection` 管 Exa 的连接：第一次搜索时用 pi-mcp 的 `McpClient` 加 `StreamableHttpTransport` 连接，之后复用；同时到达的搜索共用一次连接过程。连接层面的失败（`isConnectionFailure()`）丢掉客户端，重连再试一次。整个连接过程由 `mcp/connect.ts` 的 `connectWithin()` 限时，和单个请求的超时一样：pi-mcp 只给 initialize 设了超时，之后的 notifications/initialized 没有；到时关闭客户端，按 `McpTimeoutError` 出错，不重试。等连接时用 chord 的 `awaitWithContext()`，中止只结束这一次等待。连接过程一建好就挂一个空的 `catch`：开始时中止信号已经触发的调用不等它，没有别的调用在等时，连接失败会成为未处理的拒绝，Node 会因此结束后端进程。`close()` 断开，之后不再连接。`ExaOptions` 是只给测试用的地址和超时。
  - `createWebSearchTool()` 建 web_search；`describeFailure()` 把 pi-mcp 的错误换成中文说明。出错说明里 Exa 给的文字经过 `firstLine()`：只取第一行，截到 200 个字符。
- `error-reason.ts`：`errorReason()` 取错误的原因，`AggregateError`（一个主机名的几个地址都连不上）时列出每个地址的原因。两个工具共用。

**共用（shared/）**

- `atomic-write.ts`：只用 Node 自带的模块，`server/` 和 `cli/` 都用它。
  - `writeAtomically()` 先写同一目录的临时文件 `<文件名>.<UUID>.tmp`（0o600）并落盘，再用 `renameWithRetry()` 改名替换：Windows 上遇到 EPERM、EACCES、EBUSY 时稍等再试，最多 10 次，按次数算、不按时间（后端被同步任务占住时计时器等不到）。失败时删掉临时文件，再把错误抛出去。后端的 models.json、TGA.md、笔记文件和 CLI 的配置文件共用。
  - 路径是符号链接时，`resolveTarget()` 先用 `realpath()` 找到它最终指向的文件，临时文件写在那个文件旁边，改名替换的也是它，链接保留；解析不了时（比如文件还不存在）用给定的路径。npm 的 write-file-atomic 也这样做。
  - `removeLeftoverTemps()` 删掉一个文件上次没写完留下的临时文件（进程在写入中途被强行结束时会留下），删不掉的交给日志，不抛错。它也经 `resolveTarget()`，到临时文件实际所在的目录去找。`startServer()` 拿到单实例锁以后，对 models.json 和 TGA.md 各调一次；CLI 不清理配置文件的残留（SPEC 第 2 节）。`removeLeftoverTempsIn()` 删掉一个目录里所有的残留临时文件，不进子目录，给里面文件很多的 `memory/` 用（`Memory.open()` 调用）。
- `time-parts.ts`：只用 JavaScript 自带的 `Intl`，`server/` 和 `cli/` 都用它。`dateTimeText()` 写成 `2026-12-12 周六 09:00`（定时任务的时间、后台命令的起于几点）；`durationText()` 写用时（为零的单位不写、满 1 小时不写秒，后台命令和子 agent 的用时、时限）；`minuteText()` 写成 `2026-12-10 20:15`（笔记的来源、搜对话的结果、定时任务清单里的建于几点）。`SYSTEM_TIME_ZONE` 是进程启动时读到的系统时区，后端的时间标记、定时任务、记忆和记忆整理都用这一个。`timeParts()` 把毫秒时间戳按给定时区拆成日期、星期（周一……周日）、时分和时差，用 `Intl.DateTimeFormat`（`en-US`，星期按 `WEEKDAYS` 换成中文，时差用 `longOffset`）；格式化器按时区缓存，每次请求都要给上下文里的每条用户消息加标记，新建一个格式化器比格式化一次慢十几倍。后端的时间标记（`extension.ts`）、定时任务（`schedule/`）、后台命令（`background/command.ts`）和 CLI 的 `schedule` 结果行（`ui/render.ts`）都用它。
- `serial-queue.ts`：`SerialQueue`，排队执行，只用 JavaScript 自带的 `Promise`，`server/` 和 `cli/` 都可以用。`run(work)` 排到队尾，前面的都结束（成功或失败）以后才开始，返回这一件自己的结果，失败只抛给它的调用方；`idle()` 等到调用时已经排着的都结束。读出文件再写回、往文件末尾追加这类中间不能插进别的读写的操作用它。
- `text.ts`：处理文字的小函数，只用 JavaScript 自带的功能，`server/` 和 `cli/` 都可以用。`collapseSpaces()` 把连续的空白（包括换行）合成一个空格、去掉首尾空白；`charCount()` 按码点数字数；`clip()` 把文字截到固定长度（按码点算），末尾加"…"，对话标题、网页标题、Exa 的出错说明、定时任务和后台命令的摘要、子 agent 的摘要都用它；Router 压缩时工具结果截断加的是"……"，在 `router/compaction.ts` 里另写。要放进一行的文字（标题、备注、摘要）先经 `collapseSpaces()`。
- `abort.ts`：`checkAborted(signal)`，signal 已经触发时抛出"已中止"，只用 JavaScript 自带的 `AbortSignal`。工具和后台任务在写之前、下载模型和提取网页正文在开始之前各查一次。报错给模型和日志看，所以写中文，不用 `AbortSignal` 自带的 `throwIfAborted()`（它抛的是英文的 `AbortError`）。

**CLI（cli/）**

- `cli.ts`：`cliCommand()` 是 `tga cli`：解析参数，定下配置文件的路径（默认 `~/.tgagent/cli/config.json`，`--config` 换一个，相对路径用 `resolve()` 转成绝对路径），读配置，检查是否在终端里，再由 `runUi()` 打开连接和界面。
  - 当前对话变了，由传给连接的 `onConversationChange` 交给 `conversationSaver()` 排队写回配置文件。
  - 退出时，先读掉残留输入、恢复终端，再关闭连接，等排着的写回结束（`idle()`），然后调 `process.exit(0)`（pi-coding-agent 也这样），不让残留的句柄把进程挂住。
- `config.ts`：CLI 的配置文件，路径由调用方传入，测试用临时目录。
  - `loadCliConfig()` 读取并校验，不存在时用默认值新建（上层目录一起建）；没有令牌时抛 `ConfigError`，说明令牌在哪里，不从任何地方复制。
  - `saveCurrentConversation()` 先重新读一次文件，只换掉 `currentConversation`，其他字段用文件里现在的；文件写错或不见了时不写，抛出一句简短的原因。
  - `conversationSaver()` 让写回排队（`shared/serial-queue.ts` 的 `SerialQueue`），一次失败不影响后面的；`idle()` 等排着的都结束。
  - 写入都经 `shared/atomic-write.ts` 的 `writeAtomically()`。
- `connection.ts`：`openConnection()` 返回 `Connection`，有 `state`、`send()`、`abort()`、`list()`、`create()`、`switchTo()`、`models()`、`setModel()`、`setDreamModel()`、`resolveProvider()`、`addProvider()`、`usage()`、`tasks()`、`mcp()`、`close()` 十五个成员。
  - 状态每次变化都换一个新对象，并调用 `onChange`。状态里有当前对话的编号 `conversationId`。
  - 不带参数的请求（`list()`、`models()`、`usage()`、`tasks()`、`mcp()`）共用 `read()`：检查是否连着、发请求，失败时设置失败原因，成功时清除。`mcp()` 会触发全局重载，断线后不自动重发。
  - 没连上时的"没有连上后端，无法……"都由 `notConnected()` 写；令牌被拒以后它什么都不写，失败原因一直是被拒的说明。
  - 连不上的原因记在状态的 `connectFailure`，不放进操作失败共用的 `error`。每次发起连接时清空 `attemptFailure`；网络错误（`networkReason()`，先记下的为准）、握手收到 401 和 403 以外的状态、心跳超时时记下；连接关闭时写进 `connectFailure`，这次没记下时沿用上一次的；订阅成功时清除。
  - `send()` 在新建或切换期间、令牌被拒以后返回 false，不收消息。
  - `setModel()` 要求已连接、没有切换正在进行，不要求待发列表为空。`setDreamModel()` 只要求已连接，不带对话编号。两种选择和 `addProvider()` 没收到回应就断线时都不重发，提示去看结果。
  - `resolveProvider()` 可以带一个 AbortSignal：中止以后结果回来也不管，不改失败原因。添加框按 Esc 时中止它。
  - 内部负责：请求编号配对、心跳超时、重连间隔（`reconnectDelay()`）、按输入顺序逐条发送（`flush()`）、本地视图和 `ConversationTranscript`、补缺口（`fillGaps()`）、发送前检查大小（`MAX_TEXT_BYTES`）。
  - 附上的笔记（状态里的 `attachedNotes`，按条目编号）：视图每次更新后，`askAttachedNotes()` 把还没问过的用户消息攒起来发 `attachedNotes`（每次最多 200 条，`askedNotes` 记着问过的）；`notes.attached` 推送直接改。推送按到达的先后编号（`notePushes`），每条消息记下最后一次推送的编号（`pushedNotes`），回应里比请求发出时还新的推送过的条目不覆盖。回应成功时按这次问的条目逐条更新：列了的换上，没列的去掉；问失败时不动已有的显示。问失败的从 `askedNotes` 里拿掉，下次再问；切换对话、重新订阅时 `askedNotes` 换新的，再问一遍。
  - 切换对话：`canChange()` 检查前提，`switchTo()` 先用 `entries` 确认目标存在，`watchInstead()` 换掉当前对话、退订旧对话、订阅目标。
  - 订阅成功后，当前对话和上次记下的不同（切换过，或回退到了根对话）时，`remember()` 调 `onConversationChange`。连接层不碰配置文件。
  - 不依赖 pi-tui。
- `commands.ts`：斜杠命令。
  - `parseCommand()` 把提交的文字解析成命令、"参数不对"（`badArgs`，附上用法）或普通消息。
  - `commandAutocomplete()` 是命令菜单的补全来源：包一层 pi-tui 的 `CombinedAutocompleteProvider`，只在以 `/` 开头时给出命令名，不给文件路径。
- `ui/app.ts`：`startApp()` 在 pi-tui 的 `TuiMainScreen` 上搭界面。
  - 一开始调用 pi-tui 的 `setCapabilityOverrides({ hyperlinks: false })`：回答里的 Markdown 链接不用终端的超链接，显示成"文字 (地址)"。
  - 从上到下依次是：对话内容、正在生成的回答、正在运行的工具调用、排队和待发的消息、状态栏、最下面一块。最下面一块是个容器，平时放输入框；打开对话列表、模型列表时换成 pi-tui 的 `SelectList`，`/model add` 时换成添加框，`/usage`、`/tasks`、`/mcp` 时换成只读面板 `InfoPanel`，关掉再换回来。换上去的东西记在 `panel` 里，由 `showPanel()` 换上、`closePanel()` 换下。
  - `openUsage()` 经 `Connection.usage()` 读出所有对话的合计，和当前对话的 `pi.usage`（`currentUsage()`）一起交给 `usageLines()` 写成几行，放进只读面板；`openTasks()` 经 `Connection.tasks()` 读出任务，交给 `tasksLines()`。
  - `openMcp()` 先显示等待面板，再经 `Connection.mcp()` 请求重载。只有原等待面板仍在时才用结果替换它。
  - 回车时用 `parseCommand()` 分发。界面自己的提示（`hint`：命令的用法、models.json 的问题、添加成功等）显示在状态栏的失败原因那一行，盖住连接层的失败原因；下次提交或关掉列表、添加框时清除。
  - `openModelList()` 复用同一个列表，按命令选中当前聊天模型或全局整理模型。`/model dream` 在列表上方写明全局范围，保存成功后由 `selectDreamModel()` 显示提示。 `/model dream off` 直接调用 `selectDreamModel(null)`。
  - `openAddBox()` 打开添加框，识别地址交给 `Connection.resolveProvider()`（带一个按 Esc 时中止的 signal），填好后先关掉添加框，再由 `addProvider()` 发出请求、显示灰色提示。
  - 条目组件按条目编号缓存，只给新条目建组件；换了对话就清空。用户消息附上了笔记时，组件是消息和 `attachedNotesView()` 叠在一起（`stacked()`）；缓存里记着当时的笔记，状态里这条的笔记换了就重建。
  - 排列条目时，`rememberCalls()` 把回答条目里工具调用的参数按调用编号记进 `calls`，换了对话就清空。结果条目的调用行和正在运行的调用都从这里找参数。回答条目排在它的结果之前，所以通常建结果的组件时参数已经记下了。
  - 例外是回答还在缺口里的结果：建组件时找不到参数，缓存里用 `missingCall()` 记下缺参数的调用编号；补齐缺口、找到参数以后，重建这一条。
  - 按键监听在输入框、列表和添加框之前处理 Esc 和 Ctrl+C。命令菜单、列表或添加框打开时，Esc 交给它们去关。
  - 没发出去的消息，按粘贴的方式放回输入框。
- `ui/add-provider.ts`：`AddProviderBox` 是添加框，实现 pi-tui 的 `Component` 和 `Focusable`。
  - 每一项换一个新的单行输入框 `Input`，焦点跟着转过去：输入框靠焦点给出光标位置，输入法的候选框才会出现在对的地方。
  - 只管填写和显示；识别地址、提交和取消交给调用方。识别期间再按回车不重复发请求。
  - 填的内容不经过输入框 `Editor`，所以不进它的历史；密钥填完后只显示"已填写"。
  - 后端给的厂商名经过 `safeText()` 再显示。
- `ui/info-panel.ts`：`InfoPanel` 是只读面板，实现 pi-tui 的 `Component`。显示建它时给的几行字，不刷新；每行按宽度截断，超过 `INFO_ROWS`（15）行时 ↑↓、PageUp、PageDown 翻；最后一行灰色写调用方给的说明、翻页的位置和"Esc 关闭"。Esc 和回车交给调用方关掉。文字由调用方先去掉控制序列。`padColumn()` 按终端里的宽度（`visibleWidth()`）在后面补空格，各只读面板用它对齐各列。
- `ui/usage-panel.ts`：`usageLines()` 把当前对话的账本和所有对话的合计写成 `/usage` 面板的各行：两块，每块按模型（和有用量的工具）一行，名字、输入（缓存命中率）、输出、费用四列一起对齐（`padColumn()`）；`USAGE_NOTE` 是面板最后一行说明的前半句。token 和费用的写法用 `render.ts` 的。
- `ui/mcp-panel.ts` 的 `mcpLines()` 先列配置未生效的警告，再按服务显示连接状态、工具数和问题。服务名和诊断先去掉控制序列和换行。
- `ui/render.ts`：显示规则，只把数据变成 pi-tui 的组件或文字，不碰终端。
  - `entryView()`：条目。工具结果交给 `toolResultView()`：调用行（`callLine()`，参数由 `callArgument()` 取：各工具按顺序取哪几个参数记在 `CALL_ARGUMENTS`，记成 `null` 的工具不显示参数，`edit_tga_md` 就是这样；`recall` 没有关键词时写"条目 N 前后"；`schedule` 由 `scheduleArgument()` 按动作取：建时是 cron 加内容、列出时是"列出"、取消时是编号；`subagent` 由 `subagentArgument()` 按动作取，编号用结果 `details` 里的（`subagentId()`），所以 `callLine()` 也收结果的 `details`；`worker` 由 `workerArgument()` 按动作取，编号和标题用 `details` 里的（`workerName()` 写 `#12《车险》`），没有 `details` 时用参数（`workerIdArgument()` 把编号写成 `#12`），新建、发时的备注由 `workerNoteLines()` 列在调用行下面，没有别的结果行；bash 在后台跑时（`inBackground()`：参数里设了 `run_in_background`，或者 `details.background`）工具名后面标"后台"）、bash 输出的最后几行（`tailLines()`；在后台跑的成功时只写"后台命令 bN 开始跑了"）、成功时的结果行（`doneLines()`：读、写、编辑写"完成"，网页工具从 `details` 取结果条数、标题、经 Jina、全文文件，`edit_tga_md` 由 `tgaMdChangeLines()` 列出删掉和加上的行，`note`、`recall` 由 `noteLine()`、`recallLine()` 写一行，范围按结果条目所在的对话说"本对话"；`schedule` 由 `scheduleLine()` 写一行，建的下次时间用 `shared/time-parts.ts` 按这台电脑的时区 `LOCAL_TIME_ZONE` 写；`subagent` 由 `subagentLine()` 写一行）或红色的出错原因；有诊断时内容的最后一项是诊断块，去掉不显示。
  - MCP 工具的调用行只写工具名。`toolResultView()` 取 `details.mcpPreview` 经 `oneLine()` 过滤后显示，缺少预览的本地错误走通常的诊断显示逻辑。
  - 读工具结果的 `details` 和回报条目的 `data` 都经 `fieldsOf<T>()`：字段名按 `protocol/details.ts` 的类型查，值当成不可信的，逐个查类型，拿不到要用的字段时退回"完成"或只显示种类名。
  - 回报的三种条目（`tga.worker-input`、`tga.worker-answer`、`tga.worker-failed`）交给 `reportView()`，按后端写的 `data` 显示：直接说的话用 `UserText` 加一行"▸ worker  发给 …"；回答是彩色的一行（编号、标题、时间，`reportCause()` 写起因）加缩进两格的 Markdown（`paddingX` 为 2）；没答成是一行红字。时间取条目里那条消息的 `timestamp`，按 `LOCAL_TIME_ZONE` 写到分钟。`data` 认不出时显示种类名。CLI 不引用后端的模块，这三个种类名和起因的写法在这里另写一份，和 `server/router/report.ts` 对应。
  - `LiveToolsView`：正在运行的调用。可以反复 `update()`。
  - `attachedNotesView()`：用户消息下面附上的笔记，灰色、缩进两格，"附上了 N 条记忆"和每条一行"编号 内容"，按宽度截断（和工具调用一样用 `ToolCallView`）。
  - 每次工具调用是一个 `ToolCallView`，渲染时按宽度截断每行。工具的参数和输出先经过 `safeLines()`：去掉控制序列、制表符换成空格、按行拆开，再把剩下的控制字符换成空格。网页标题、网址、文件名和 TGA.md 的行经过 `oneLine()`，拼成一行。
  - 其他来自后端的文字（用户消息、回答、标题、模型名、出错原因、提示等）交给组件之前经过 `safeText()`：和 `safeLines()` 一样处理，再按换行拼回去，保留换行。
  - `AnswerView`：回答。可以反复 `update()`，复用已有的 Markdown 组件；工具调用块不显示。
  - `liveAnswer()`、`statusText()`：正在生成的回答、状态栏。`statusText()` 的第一行最后是当前对话的用量（`usageParts()`：`currentUsage()` 取视图里的 `pi.usage`，`usageTotal()` 把模型和工具两部分加起来）；有界面的提示（`Hint`）时显示提示，红色或灰色；没有时由 `failureText()` 依次取：`error`、没连上时的 `connectFailure`、模型请求的重试、`runFailure`，`runFailure` 后面由 `stuckText()` 接上还有几条排着的消息没回答。
  - 用量的写法：`tokensOf()`（输入、输出、缓存读、缓存写之和）、`tokenText()`（照 pi 的 `formatTokens()`）、`costText()`（"约 $"加三位小数），状态栏和 `usage-panel.ts` 共用。`localTimeText()` 按这台电脑的时区把时刻写成"月-日 星期 时:分"，`schedule` 的结果行和 `/tasks` 面板共用。
  - `QueueView`：排队和待发的消息。每条按宽度折行以后最多显示 3 行，多了再加一行"……还有 N 行"（`fold()`）；折行的结果按宽度缓存，消息没变时 `update()` 什么都不做。
  - `conversationItem()`、`ago()`：对话列表的一行、"多久之前"。
  - `modelItem()`、`currentModel()`、`sameModel()`、`problemsText()`：模型列表的一行、当前模型、比较两个模型、models.json 的问题。
  - 16 色的主题，输入框、命令菜单、对话列表和模型列表共用；灰色 `gray` 也给添加框用。

**部署（deploy/）**

这些文件不是 TypeScript，不在 npm 脚本的检查范围里。怎么装、怎么用见 `deploy/README.md`，行为见 SPEC 第 9 节。

- `sandbox/Containerfile`：执行环境的镜像 `tga-sandbox`。Ubuntu 24.04，预装常用的命令行工具、Python 和 Node，以及浏览器 agent-browser（固定 0.45.0，连同它下载的 Chrome、系统库和中文字体，约 1.4 GB）；镜像里设了两个 agent-browser 的变量：关掉"Chrome 是否过时"的检查，浏览器闲置 10 分钟退出。守护进程不在镜像里。
- `sandbox/create.sh <容器名> <工作文件夹>`：用这个镜像创建容器，只创建、不启动。部署和测试共用。工作文件夹挂成容器里的 `/workspace`；守护进程从脚本所在仓库的 `node_modules` 里按架构选出来，只读挂到 `/opt/pi-env`，版本总和后端装的 pi-env 一致；网络用 slirp4netns；容器的命令是 `sleep infinity`，等后端用 `podman exec` 来启动守护进程。不映射端口，不加权限，不传环境变量。服务器上给它的工作文件夹是磁盘映像里的 `/var/lib/tga-sandbox/workspace`，不是数据目录里的那个挂载点：映像没挂上时路径不存在，容器启动失败，不会写到系统盘上。
- `sandbox/tga-sandbox.service`：容器的服务，是 tga 账户的用户级服务（装在 `/etc/systemd/user/`，只给 tga 启用）。`podman start --attach` 启动、`podman stop` 停止同一个容器，退出了 5 秒后重启。启动前检查 `server/workspace` 是挂载点。不做成系统服务的原因：后端在 `tga.service` 里，`podman exec` 要把进程放进容器的 cgroup，两个系统服务之间内核不允许；都在 tga 的用户级 systemd 名下就可以（DECISIONS 2026-12-09"原型以后的调整"）。
- `sandbox/user-limits.conf`：加在 `user@<tga 的用户编号>.service` 上的补充配置（装在 `/etc/systemd/system/user@<编号>.service.d/`）。内存、CPU、进程数的上限和 `IPAddressDeny=` 的网段都在这里；另有一条 `RequiresMountsFor=`，让 tga 的用户级 systemd 等映像和工作文件夹挂上以后再启动。容器、容器的网络进程（slirp4netns）、`podman exec` 和它在容器里起的进程都在这个服务的 cgroup 里，所以一处就管住了。
- `tga.service`：后端的 systemd 服务。以 tga 账户运行 `/opt/tgagent/src/main.ts serve --sandbox tga-sandbox`，开机自启，出错退出时 5 秒后重启。`ExecStart` 外面套了一层 `sh -c`，现算出 `XDG_RUNTIME_DIR=/run/user/<tga 的用户编号>`：rootless Podman 靠它找到运行状态和 tga 的用户级 systemd，systemd 不给系统服务设这个变量。不声明和容器的先后。带一组加固选项（SPEC 9.1）：不能提权，文件系统只读（数据目录可写，`/home`、`/run/user` 不受这一项限制），自己的 `/tmp` 和 `/dev`，碰不了内核参数、模块、日志、cgroup、时钟和主机名。
  - 给它加选项前要先想清楚一件事：后端用 `podman exec` 起的进程（守护进程和它在容器里执行的命令）是后端的子孙进程，`NoNewPrivileges`、系统调用过滤（seccomp）和 `oom_score_adj` 都会被它们继承；挂载命名空间的限制、cgroup 上的限制和权能上限不会（进程进了容器的命名空间和 cgroup，权能在进入用户命名空间时重置）。所以新加的选项要在容器里实测有没有连带的影响，办法见下面"在 WSL2 里验证"。
- `backup.sh`：备份脚本，由 `tga-backup.service` 以 root 运行。读 `/etc/tga/backup.env`（要归 root、权限 600），一次备份是一个 Release，里面两个包，都经管道用 age 加密：先以 tga 身份用 `VACUUM INTO` 生成 tga.db 的副本，和数据目录里工作文件夹以外的文件（含可选的 `mcp.json` 及其中的凭据，不含全文索引 `memory/index.db`、向量模型 `models/` 和残留的临时文件）打成第一个包，用 gh 建 Release 传上去；再以 root 把工作文件夹打成第二个包（里面可能有 tga 读不了的文件），边打边量，超过 2000 MiB 就不传、以失败结束，否则传到同一个 Release。工作文件夹的包传不成，不连累第一个包。配置里的变量不导出，令牌只交给 gh，以 tga 身份运行的命令继承不到。
- `tga-backup.service`、`tga-backup.timer`：每周一 0 点备份一次，关机错过了开机补跑。服务设了 `PrivateTmp`，临时文件后端看不到；设了 `HOME=/root`：systemd 不给 root 的服务设 `HOME`，gh 要用它找配置目录。
- `README.md`：服务器的准备、安装、更新、连接、查看和修改、MCP 服务配置和撤权、常用检查、备份、恢复，以及执行环境的容器（安装、进容器看看、重建、映像写满、映像没挂上）。

改了 `backup.sh` 或这两个 systemd 文件，在 WSL2 里验证：建 tga 账户、数据目录、`/etc/tga/backup.env` 和 `/opt/tgagent`，换上一个记下参数、把附件复制出来的假 gh，经 systemd 跑一次，再解密检查两个包里的内容；另用 shellcheck 检查脚本。工作文件夹里放一个归别的用户编号、权限 0700 的目录（容器里解开带归属的压缩包以后的样子），看它进了第二个包；再放一个 3 GiB 的稀疏文件（`truncate -s 3G`，不占盘），看超过上限时只传了第一个包、服务显示失败。恢复的步骤照部署说明 8.2 走：没有磁盘映像时，工作文件夹用 `mount --bind` 挂到数据目录里。`PrivateTmp` 同时管 `/tmp` 和 `/var/tmp`，假 gh 要把东西复制到别处。

改了 `sandbox/` 下的文件、`tga.service`，或者部署说明里和容器有关的步骤，也在 WSL2 里验证：照 `deploy/README.md` 第 2 节和 9.1 从头装一遍（代码用工作区的副本，models.json 用虚构的），再试更新、重建、写满映像、恢复和重启。说明里的命令以一个能 sudo 的普通账户执行，不要用 root：带通配符的路径由执行命令的账户自己的 shell 展开，以 root 执行时，普通账户进不了的目录出的问题看不出来。几件只有 WSL2 才要注意的事：

- WSL2 里宿主的域名解析服务在 10.255.255.254，在要挡的网段里，要照部署说明 9.1 第 4 步放行它，容器才解析得了域名。服务器上是 127.0.0.53，不用。
- WSL2 里根目录的挂载传播方式是 private（服务器上是 shared）。rootless Podman 一直留着它第一次运行时的那个挂载命名空间，之后在宿主上新挂的东西，它在 private 时看不到。恢复步骤里重新挂的绑定挂载就是这样，所以容器挂的是映像里的路径，不经过那个挂载点。
- `wsl --terminate` 再启动，相当于断电重启，用来看开机以后各部分是不是自己恢复。
- 要让后端服务真的经容器执行工具，又没有真的模型：把 `tga.service` 的 `ExecStart` 临时换成一个用假模型启动后端的脚本（照用户消息里的 JSON 调用工具），再用一个小的 WebSocket 客户端发消息、读回工具结果。这两个脚本是验证时临时写的，不在仓库里。
- 看加固选项有没有连带改变容器里的行为：让后端经容器执行一段检查脚本，打印 `/proc/self/status` 里的 `NoNewPrivs`、`Seccomp_filters`、`CapBnd` 和 `/proc/self/oom_score_adj`，再试设 suid 位、`linux32`、跑 32 位程序、新建用户命名空间、普通用户 sudo。每个选项单独加上跑一遍，和不加时比。
- 上限用 cgroup 的文件核对：`/sys/fs/cgroup/user.slice/user-<编号>.slice/user@<编号>.service/` 下的 `memory.peak`、`memory.events`、`pids.current`、`cpu.stat`。

服务器上的验证是同一套办法，模型换成真的：用脚本连上后端，在一个专门的测试对话里让模型执行指定的命令（B-2 的结果见 `docs/phases/done/phase-b-2.md`）。

## 3. 依赖方向和不变量

依赖方向：

- `protocol/` 只描述消息，不依赖 `server/` 和 `cli/`。运行时只依赖 pi-schema；pi-durable、chord 的类型用 `import type` 引入。
- `shared/` 只用 Node 自带的模块，不依赖 `protocol/`、`server/` 和 `cli/`。
- `server/` 和 `cli/` 互不依赖，通过 `protocol/` 共享消息定义和工具结果、回报条目的形状（`details.ts`），通过 `shared/` 共用写文件、处理文字和时间、排队的函数。
- `cli/connection.ts` 不依赖 pi-tui；`cli/ui/` 只通过 `Connection` 拿数据、发请求。出现第二个客户端时，再考虑把 connection 挪到共用的位置。
- 入口 `main.ts` 引 `server/` 和 `cli/`，别的都不引它。

`server/` 内部的方向：把 `server/` 下的每个子目录、每个直接放在 `server/` 下的文件各算一个模块，从下到上排成五组，一个模块只能引排在它前面的（同一组里也按先后）。只引类型的也算。

1. 基础，不知道有哪些功能：`startup-error`、`config-json`、`text-file`、`compaction-summary`、`header-line`、`storage`、`data-dir`、`models`、`model-config`。
2. 功能，各管一件事：`conversations`、`execution-env`、`relay`、`tga-md`、`skills`、`mcp`、`web`、`schedule`、`background`、`subagent`、`memory`、`dreaming`、`tasks`。
3. worker 的扩展 `extension`：把功能装到一起。
4. `router`：建在 worker 之上，可以用 worker 的扩展和各功能，反过来不行。
5. 组装：`harness`、`handlers`、`gateway`、`serve`、`serve-command`。

下面的模块要用上面的东西时，由上面的传进来，不反过来引：`recall` 要显示的对话标题归 Router 管，由 `serve.ts` 把 `shownTitle()` 经 `tgaExtension()` 传给它；取消任务的函数由 `harness.ts` 传给 `schedule`。几个模块都要用的类型和小函数放到基础那一组（`storage.ts`、`header-line.ts`）或 `shared/`，不放在其中一个功能模块里。文件之间不许有循环引用。

这些方向由 `test/dependencies.test.ts` 检查：两张表（四块之间谁能引谁、`server/` 里模块的先后）写在测试开头，和这里保持一致。加新模块时把它放进表里它要引的那些模块后面，不在表里的模块测试会报出来。

要一直保持的约束：

- 单实例锁的 SQLite 连接由 `data-dir.ts` 的 `heldLocks` 一直持有。node:sqlite 的连接被垃圾回收时会自动关闭，锁也就丢了，所以不能只靠调用方留着释放函数。
- 所有 pi-durable 调用都用 `BACKGROUND_CONTEXT`。
- `harness.resume()` 只在网关开始监听以后调：在这之前的任何一步失败，上次没做完的工作（模型请求、网页请求）都不能先发出去。监听之后、`resume()` 之前收到的请求照常处理：按 pi-durable 规范 2.2，只读的调用不启动调度，`submit()`、`abort()` 等会顺带启动。
- watch 的推送顺序固定：先回 `result`，再推送 `watch.value`，之后才推送 `watch.ops`。
  - `watch.value` 用的是建立 watch 时的 `handle.value`。监听函数要等 `watch.value` 发出后才推送增量。
  - 同一连接、同一对话的 watch，在第一次 await 之前就占好位置，同时到达的第二个 watch 会被拒绝。
- 推送要等交给网络（`ws.send` 的回调）后才返回，客户端慢时的积压交给 pi-durable 合并增量，TGA 不另设队列。
- 每个请求恰好回一条 `result`，处理函数里的异常都转成错误码。
- 列出对话只读不写：在一次 `harness.commit()` 里只读数据，不写任何东西，提交照常成功。
- 日志和错误信息不带令牌、密钥和对话内容。配置文件的报错只说位置和原因，不带值；JSON 语法错误只给行号和列号。
- 模型密钥通过 `addProvider` 请求写入 models.json。CLI 不把它放进状态、提示和输入框的历史，后端不把它写进日志、回应和报错。MCP 的鉴权头或环境变量只交给相应服务，工具定义里不带配置，错误说明不转发程序的标准错误。
- 模型配置只在 `model-config.ts` 里换。重新读取和添加厂商排队进行，不能交错：添加要先读出文件再写回，中间插进别的读写会丢掉别人的改动，或者换上旧的那份。添加写好后直接换上写之前检查过的那份，不再重新读文件。
- Harness 拿到的是取当前配置的函数，不要改成传一份固定的 `Models`：换了配置要对之后的请求马上生效。
- 有副作用的工具（写文件、执行命令、改 TGA.md、改笔记、建和取消定时任务、调用配置的 MCP 工具，以及以后发消息之类的工具）要在定义里声明 `executionMode: "sequential"`；只读的工具保持默认（`recall` 显式写了 `parallel`）。这样同一次回答里有先后关系的调用按模型给出的顺序执行，只有读的一轮才同时执行。网页工具保持默认：web_search 只读；web_fetch 虽然写全文文件，但文件名每次调用都不同，模型事先也不知道，不存在先后问题。
- 对话的执行环境只由 `Execution.env()` 建，模型给出的 bash 命令只经 `WorkspaceEnv.exec()` 执行。本机守护进程带着后端的全部环境变量，命令拿到过滤后的副本。stdio MCP 程序由开发者指定，按服务启动，执行位置跟随同一个 `--sandbox`。
- `Execution.env()` 不能做读写、不能抛错：pi-durable 每次调用工具、每次准备请求前都调用它，它一抛错这次调用就出错，连用不到执行环境的 web_search 和 `edit_tga_md` 也一样。连不上守护进程，是之后某一次操作自己的出错。
- 后端自己不替模型打开文件、不起命令：四个工具和 web_fetch 存全文都经执行环境，交给守护进程。以后新增要碰模型的文件的工具也这样做，换成容器以后它们才一起被隔离。
- 执行环境的连接只有一条，由 `startServer()` 建；关闭后端时在 Harness 关闭之后断开，这时已经没有工具调用在用它。断开以后守护进程结束它起的所有命令再退出。
- 系统提示片段只在内容真的变了时才变，不能放当前时间之类每次都变的内容：片段一变，pi-durable 就写一条 `pi.system`，厂商那边的缓存也跟着失效（每次压缩以后 pi-durable 也会重写一条完整的，这和片段无关）。`environment` 只随执行环境给的系统、工作文件夹、数据目录和时区变，`tga_md` 只随 TGA.md 的内容变，`skills` 只随 skill 的目录变（不放 SKILL.md 的修改时间之类）。每条消息的时间放在 `beforeRequest` 加的标记里，标记只用于那一次请求，不进存储。
- 片段 `tga_md` 读不了文件时要抛错，不能返回 `undefined`：抛错时 pi-durable 沿用这个对话已经显示的内容；返回 `undefined` 会让每个对话都撤掉这个片段、各写一条 `pi.system`，一次暂时的读错误就会让模型看不到 TGA.md，还打乱缓存。片段 `skills` 读不了 skill 文件夹本身时同样抛错；某个 skill 读不了只算它没加载上，列在目录末尾。
- skill 文件夹是后端直接在本机碰的，不经执行环境，是"后端不替模型打开文件"的例外，只做两件事：读目录，只列 `skills/` 这一层、读每个 SKILL.md 的前 64 KiB；启动时写内置的两个，只删、只写这两个文件夹。两件都不跟随链接：`skills/` 本身是链接时抛错，文件夹、SKILL.md 是链接的不加载，打开时带 `O_NOFOLLOW`；删内置的时候是链接只删链接，`skills/` 本身是链接时不写。打开时还带 `O_NONBLOCK`：看过以后被换成命名管道时，不带它的打开会一直等，占住 libuv 线程池的一个线程，进程也退不掉（B-9 整体审查第 1 条）。容器模式下这个文件夹模型写得了，跟着链接走就可能读到数据目录里的密钥，或者删到别处去；以后在这里多碰别的文件，也要守住这几条。
- 容器模式下，后端读的 `<数据目录>/workspace/skills` 和容器里的 `/workspace/skills` 要是同一个文件夹：服务器上靠 `workspace/` 的绑定挂载（deploy/README.md 9.1 第 3 步）保证，测试里用一个链接模拟（`sandbox.test.ts`）。换部署方式时要守住，否则目录和容器里实际有的对不上。
- TGA.md 的写入有两个入口，共用 `Memory` 的写入队列（`queued()`），排查写入和并发问题时两条都要看：
  - 日常编辑经 `edit_tga_md`：一个后端只建一个这个工具（在 `tgaExtension()` 里），调用交给 `memory.queued()` 排队，改完先过 `applyTgaMdEdits()` 的上限检查，再由 `writeAtomically()` 写入。
  - 后台整理经 `dreaming/write.ts` 的 `writeBatch()`：方案先由 `dreaming/validate.ts` 的 `validatePlan()` 检查（只改用户一节、长度），再在 `Memory.changeFiles()` 的队列里核对原文和前后摘要，由 `writeAtomically()` 写入，替换前再核对一次。
  - 以后再新增改 TGA.md 的途径，也要走这个队和相应的检查，否则同时改会丢掉别人的修改，长度也不受控。
- 笔记文件和笔记的全文索引只经 `Memory` 改：一个后端只建一个（`startServer()` 里），它的操作排一个队，每个操作先 `#refresh()` 跟上手工改动再写。日常的 `note` 走 `addNote()`、`editNote()`、`deleteNote()`，后台整理整批写走 `changeFiles()`，都在这个队里。以后新增改笔记的途径也走这个队，否则同时改会丢掉别人的修改，索引也会和文件对不上。
- 附上记录只经 `Memory` 改，和笔记文件排同一个队：附上（写记录）和删笔记（清记录）不能交错。附上记录是派生的数据，不进 tga.db，原始对话不变；以后要从别处改它（比如删除对话），也走这个队。
- 发请求前的钩子先附上笔记、再加时间标记：标记要在消息最前面，附上的那段在最后；两者都只用于这一次请求。
- 全文索引是派生的：删掉、坏了、切法变了都要能从笔记文件和 tga.db 重建，不往里放别处没有的数据；笔记的向量也一样，能重算，删笔记时连同它的向量一起删。对话的索引只读 tga.db，不写；以后用户要求删除对话或消息时，要连同这里收进来的消息一起删掉（AGENTS.md 的架构约束：删除时连同派生内容一起删除）。改了切词的规则或表结构，就把 `TOKENIZER_VERSION` 或 `SCHEMA_VERSION` 加一，旧索引在启动时重建，不做迁移。
- `Memory` 关掉全文索引是在 Harness 关闭之后：这时已经没有工具调用在用它。后台补对话的索引在 Harness 关闭之前停下：它读条目要用 Harness 的提交。
- CLI 显示来自后端的文字前，一律先去掉控制序列：工具的参数、输出和网页标题经过 `safeLines()`（或在它之上的 `oneLine()`），其他文字经过 `safeText()`。它们可能来自磁盘上的任意文件或网页，不能让其中的控制序列和控制字符控制终端。新增显示后端文字的地方也要这样做。
- web_fetch 的网络请求（包括发给 Jina Reader 的）都经过 `download.ts` 的下载器：每个连接建立时检查实际要连的 IP，重定向的目标重新检查网址。不要改用 fetch 或另开连接，否则域名先解析到公网、连接时再解析到内网（DNS 重绑定）和重定向到内网就拦不住了。
- `extension.ts` 里的 `markExternal()` 按 `WEB_TOOLS` 集合和 `mcp__` 前缀识别外部内容来源。以后新增带外部内容的内置工具时也要加上相应的标记逻辑。
- Exa 的连接只有一个，由 `startServer()` 建、交给扩展；关闭后端时在 Harness 关闭之后断开，这时已经没有工具调用在用它。
- 定时任务和 `schedule` 只用 Harness 的时钟（`runtime.now()`、`api.now()`），算时间时把它交给 croner，不读 `Date.now()`：测试换成假时钟才对得上，以后 Harness 的时钟换了也一样。
- 定时任务送消息和决定下一步（接着睡或结束）在同一次 `runtime.commit()` 里：拆开的话，崩溃在两者之间就会重送，或者送了却没睡下。`ScheduleInput` 建好以后不变，改时间、改内容都是取消再建；以后要改格式就把版本加一并写 `migrate`。
- 任务里的 `runtime.commit()` 把回调的返回值当成任务的新状态：只读东西的提交，回调不返回值，读到的用变量带出来（后台命令、送信任务都这样做）。在提交里读表要排在第一次表写入（包括 `submit(tx)`、`createTask`）之前。
- 后端送进对话的消息（定时任务、后台命令、子 agent，以及 Router 的派活、回报和没答成）都带 `requestId`，崩溃以后重跑那一步也只送一次；送回子 agent 的回答按回答的条目编号去重。新加这类消息时，开头那行的前缀放进 `header-line.ts`。
- 认出子对话只靠文档 `tga.subagent`（执行环境的工厂、`subagent` 工具），列表和对话的索引只看对话记录有没有 `owner`。以后有了别的有归属的对话，要重新看这两处。
- 对话选用的扩展：Router（#1）只选用 `tga-router`，别的对话用 `defaultSettings()` 现算的默认清单（去掉 `tga-router`）。新加的应用扩展默认给 worker 和子对话。建在 #1 上的后台任务（比如记忆整理）不靠钩子拿后端服务：钩子只在 #1 选用的扩展里找，任务要的服务放进任务的定义（工厂函数），建任务也用装上的那个定义。设置不能改成固定的对象：`tga-mcp` 是 Harness 打开以后才装的。
- 读别的对话的 TGA 文档（比如 worker 的标题）用 `snapshot()`，不在提交里用 `tx.doc()`：它遇到没有的文档会建一个，只读的提交就变成了写。`pi.live`、`pi.inbox` 这类每个对话建好时就有的文档不受影响。
- CLI 重发消息时 `requestId` 不变，由 pi-durable 去重。CLI 只在切换对话时发 `unwatch`，退出时直接断开。
- CLI 只处理当前对话的推送：
  - 推送按 `conversationId` 过滤；
  - 每个 `ConversationTranscript` 只属于一个对话，切换时换新的；
  - 补缺口读回来的结果，对话已经换了就丢掉。

  ws 可能一口气同步交出几条消息，所以切换时要先改当前对话、再发 watch，旧对话迟到的推送、`watch.end` 和补缺口结果才不会写进新视图。
- 切换前先用 `entries` 确认目标对话存在，再退订旧对话。不要改成"订阅失败再订阅回原来的对话"：旧订阅迟到的 `watch.end` 会被当成新订阅结束。
- 切换对话和发送消息互斥，两个方向都要挡：`canChange()` 挡住"有待发消息时开始切换"，`send()` 挡住"切换中途来了消息"。只挡一个方向，消息就可能发到切换前后的另一个对话（`flush()` 发送时才读当前对话），重发时还可能在两个对话里各存一份。
- `ConnectionState` 每次变化都是新对象。界面比较 `view.items` 是不是同一个数组：没变时不重排条目组件。

## 4. 依赖包和工具链

| 包 | 版本 | 用途 |
|---|---|---|
| `@earendil-works/pi-durable` | 1.5.0 | 对话引擎、SQLite 存储、`ConversationTranscript` |
| `@earendil-works/pi-ai` | 1.5.0 | 模型厂商和凭据存储；测试用其中的假模型 `fauxProvider` |
| `@earendil-works/chord` | 1.5.0 | `BACKGROUND_CONTEXT`、`applyImmutable` |
| `@earendil-works/pi-schema` | 1.5.0 | 协议消息的定义和校验 |
| `@earendil-works/pi-tui` | 1.5.0 | CLI 界面 |
| `@earendil-works/pi-mcp` | 1.5.0 | MCP 客户端，连接开发者配置的 HTTP、stdio 服务和内置 web_search 使用的 Exa |
| `@earendil-works/pi-env` | 1.5.0 | 执行环境：各平台的守护进程（Rust 写的可执行文件，随包带着）和连它的 `RemoteExecutionEnv`、`Connection` |
| `@mozilla/readability` | 0.6.0 | 找出网页的正文 |
| `linkedom` | 0.18.15 | 解析 HTML，给 Readability 用 |
| `turndown` | 7.2.5 | HTML 转 Markdown |
| `piscina` | 5.4.0 | 线程池：web_fetch 的正文提取在单独的线程里执行 |
| `ws` | 8.23.1 | WebSocket 服务端和客户端 |
| `onnxruntime-node` | 1.30.0 | 在 CPU 上跑笔记的向量模型；包里带着各平台的原生库 |
| `@sctg/sentencepiece-js` | 1.3.3 | Google sentencepiece 的 WASM 版，给向量模型分词 |
| `croner` | 11.1.0 | 按时区算 cron 的下一次（定时任务）；没有依赖 |
| `yaml` | 2.9.1 | 解析 SKILL.md 开头那段（pi-coding-agent 1.5.0 也用它）；没有依赖 |

- onnxruntime-node 的安装脚本在 Linux x64 上默认另外从 NuGet 下载 GPU 用的 CUDA 文件。CI、服务器和 Linux 上安装时都设环境变量 `ONNXRUNTIME_NODE_INSTALL=skip`，不下。不写进 `.npmrc`：npm 11 对这种它不认识的设置报警告，说下一个大版本起不再支持。
- onnxruntime-node 和 @sctg/sentencepiece-js 只在 `Embedder.load()` 里动态导入。
- piscina 的可选依赖 `@napi-rs/nice`（调线程优先级的原生模块，按平台装一个）会跟着装上；TGA 不设线程优先级，不会加载它。

- 开发用：`typescript` 7.0.2、`vitest` 4.1.12、`@biomejs/biome` 2.3.5、`@types/node` 24.19.4、`@types/ws` 8.18.2、`@types/turndown` 5.0.6。所有依赖都写精确版本，`.npmrc` 设了 `save-exact=true`。
- `package.json` 的 `overrides`：
  - `"ws": "$ws"`，让整棵依赖树统一用 ws 8.23.1（见 DECISIONS 2026-12-05）；
  - `"cross-spawn": "7.1.2"`：pi-mcp 1.5.0 固定依赖的 7.0.6 有三个只影响 Windows 的漏洞，7.1.2 都已修复。pi-mcp 的 `StdioTransport` 通过 cross-spawn 启动本机服务或 podman（见 DECISIONS 2026-12-08）。
- 笔记的全文索引用 Node 自带的 `node:sqlite`，不另加依赖：Node 24 带的 SQLite（本机 Windows 的 Node 24.13 是 3.50.4，WSL2 的 Node 24.23 是 3.54.1）都编译了 FTS5。英文切词用 Node 的 ICU（`Intl.Segmenter`），ICU 的版本记在索引里，变了就重建（B-5 第 1 步核实过两边切出来一样）。
- 用 Node 24 直接运行 `.ts` 源码（擦除类型后执行），没有构建步骤。tsc 只做类型检查，打开了 `erasableSyntaxOnly`，导入时写 `.ts` 后缀。
- Windows 上 bash 工具要用 Git Bash（Git for Windows）：pi-env 的守护进程照 pi-durable 的办法找（pi-env 的 README），先找 `Program Files\Git\bin\bash.exe`，再找 PATH 里的 bash。测试里的工具调用也用它。Git 不在 Program Files 时，装了 WSL 的电脑上 PATH 里先找到的可能是 `%LOCALAPPDATA%\Microsoft\WindowsApps\bash.exe`（WSL 的应用执行别名），命令就跑进了 WSL：`tools.test.ts` 里两个环境变量的用例会失败。在 Windows 设置的"应用执行别名"里关掉它。Linux 上用 `/bin/bash`。
- Linux 上的检查：
  - GitHub Actions（`.github/workflows/ci.yml`）：每次推送在 `ubuntu-24.04` 上 `npm ci`（设 `ONNXRUNTIME_NODE_INSTALL=skip`），用 Podman 构建镜像 `tga-sandbox`（容器模式的测试要用），再跑 check、lint、test；用到的 actions 按提交 SHA 固定版本。
  - 本机用 WSL2 的 Ubuntu 24.04（和服务器同一个版本）排查 Linux 上才出现的问题：把工作区同步进去再跑，不在 `/mnt` 下直接跑；装依赖时也设 `ONNXRUNTIME_NODE_INSTALL=skip`。容器模式的测试要先装好 Podman（`apt install podman slirp4netns uidmap`），并以跑测试的账户构建一次镜像：`podman build -t tga-sandbox deploy/sandbox`；改了 Containerfile 要重新构建。
- 脚本：
  - `npm run check`：tsc；
  - `npm run lint` 用 Biome 检查源码和测试中的 `.ts`、`.mjs` 以及 `vitest.config.ts`。
  - `npm test`：vitest run。

  三者只检查 `src/`、`test/` 和 `vitest.config.ts`。
- `.gitattributes` 让文本文件统一用 LF：本机检出时转成 CRLF，biome 要求 LF。
- 本机的 `pi/` 是 pi 仓库 v1.5.0 的克隆，git 忽略，不在仓库里。
  - 用来查 pi-durable、pi-ai、chord 的源码和规范。pi-tui 不在克隆里，看 `node_modules` 里的包。
  - `pi/` 有自己的 package.json，不要在里面运行 npm 脚本：它的 `check` 会直接改文件。

## 5. 测试

- 测试都在 `test/`，用 vitest。每个用例用自己的临时数据目录，端口传 0。`vitest.config.ts` 里每条测试的时限是 20 秒（很多用例要起后端、等模型回答，自己的等待就写着 10 到 20 秒），最多 8 个进程同时跑（核再多总用时也不变，只是互相抢）。
- 只用虚构数据，不读开发者的 models.json、密钥和 `~/.tgagent`。
- 夹具（`test/fixtures/`）：
  - `faux-models.ts`：pi-ai 的假模型 `fauxProvider`，可以预设回答，设定吐字速度和上下文窗口。
  - `test-server.ts`：在本进程里启动后端，测试结束时关闭后端、删除目录。`startTestServer()` 用假模型，可以传网页工具的测试参数（`web`）、容器名（`sandbox`，给了就是容器模式）和启动前准备数据目录的函数（`prepare`），收集后端日志（`logs`）；`startFileServer()` 先在临时数据目录里写好 models.json，厂商用虚构的地址和密钥，不请求模型。
  - `sandbox.ts`：建一个 Podman 容器给容器模式的测试用（见下面"容器模式"）。
  - `fake-site.ts`：本机的假网站，按路径返回各种情况（文章、只有脚本的页面、解析出来没有根元素的几种正文、很长的标题、各种字符集、Markdown、JSON、Atom、图片、PDF、404、410、403、重定向、超大、gzip 和不支持的压缩格式、很慢、很长），记下收到的每个请求；`/jina/` 开头的路径充当假 Jina，可以设成失败或晚回应。`webOptions()` 给出访问它的测试参数：地址规则只放行 127.0.0.1，DNS 解析把 `site.test` 解析到 127.0.0.1、`evil.test` 解析到 10.0.0.1。
  - `fake-mcp.ts` 用回环地址上的 Streamable HTTP 服务记录请求头、分页、实际调用和中止，也提供经网关重载的 `reload()`。`mcp.test.ts` 用它配合假模型验证白名单、工具调用、结果、异常和关闭。`stdio-mcp.mjs` 是本机和测试容器共用的假服务，能模拟无回应、意外退出和不响应终止信号。`mcp.test.ts` 还会暂停工具调用、模型回答和清单发现，核对重载的顺序、实际调用次数与连接释放。`render.test.ts` 测 CLI 预览，`mcp-panel.test.ts` 和 `app.test.ts` 测重载面板和按键。
  - `mcp-lifecycle.test.ts` 用同一个子对话和同一个周期任务核对权限变动，检查换凭据、进程退出后重连和关停时的连接释放。另在子进程里发起工具调用，服务收到以后强行结束后端，从原数据目录重启，核对服务收到的次数和模型看到的中断结果。
  - `fake-exa.ts`：本机的最小 MCP 服务（streamable HTTP，回应用 JSON），处理 initialize、通知、`tools/call` 和 DELETE，记下每个请求；可以设成返回会话过期、429、协议错误、工具报错、空结果，断开连接，或者不回应；initialize 可以晚回应，也可以回一次指定的 HTTP 状态；之后的 initialized 通知可以一直不回应。
  - `test-client.ts`：协议测试用的 WebSocket 客户端，按请求编号配对回应，用 `applyImmutable` 维护本地视图。`createWorker()` 经网关新建一个 worker（模型照 #1 的），返回编号。
  - `child-server.ts`、`start-server.ts`：在子进程里启动后端，给需要强行结束进程的用例（单实例、崩溃重启、强行结束时正在执行的命令）用。可以预设假模型的回答，也可以让它先用 bash 执行一条命令或调用指定的 MCP 工具。
  - `tcp-proxy.ts`：CLI 和后端之间的 TCP 代理。可以切断连接、拒绝新连接、丢掉一个方向的数据，或者暂停读取后端发来的数据（模拟客户端不读数据）。
  - `emit-sigint.ts`：在 Windows 上，Node 给子进程发 SIGINT 等于强行结束它。所以子进程用 `node --import` 预先加载这个文件：标准输入每收到一行 `SIGINT`，就触发一次 SIGINT 事件。
  - `trace-imports.ts`：子进程用 `node --import` 预先加载，之后每加载一个模块就往标准错误写一行，用来检查 `tga serve --help` 不加载后端。
  - `fake-terminal.ts`：实现 pi-tui `Terminal` 接口的假终端，用来测试界面的按键和显示。行数默认 50，测内容高过一屏的情况时调小。
  - `view.ts`：把 `TranscriptView` 展开成完整的视图，再从中取出用户消息、回答等。
  - `memory-server.ts`：笔记和定时任务的测试共用：在临时数据目录上用假模型启动后端（`start()`，可以给向量器和假时钟），发消息，读条目、工具结果和笔记文件。
  - `usage.ts`：用量账本（`pi.usage`）里的一项，就是 pi-ai 的 `Usage`，分项的费用填 0，只填合计。
  - `fake-clock.ts`：Harness 的假时钟 `FakeClock`（pi-durable 没有现成的）。`now` 返回一个变量；`setTimer` 记下回调和到期时间，挂上时就到期的在事件循环的下一轮调用，其余的等测试拨钟（`advanceTo()`）；只用来释放内存的后台定时器直接拒绝（pi-durable 允许）。`jumpTo()` 不调用回调直接拨钟，模拟停机期间时间过去了。
- 和 TGA 对话、用它的工具和片段的测试，在《日常》（`server.daily`）或者用 `createWorker()` 新建的 worker 里说话：#1 是 Router，只有工具 `worker`。`router.test.ts` 测 Router：假模型按消息里的指令应答，Router 这边一行 `路由:` 开头的 JSON 是要调的 `worker`，`卡住路由:`、`卡住:` 让 Router、worker 的回答停住等测试放行（放行以后再看别的指令），`路由出错`、`模型出错` 让这一轮出错，`调工具` 让 worker 调一次 `recall`（一轮里有了工具调用，直接说的话才能插在工具调用之间）；解析前先去掉卡片和时间标记；上一次回答以后有工具结果时复述它，回报的记号排在工具结果后面也不影响。worker 每答完一轮都会往 Router 写回报，所以等"都做完"要等派活任务结束、worker 也闲下来（回报写完以后 `pi.live.run` 才没有）；一个对话里问一句要等它 `waitForIdle()`，不能只等回执。
- 几种不好测的情况：
  - 心跳：后端的心跳用 vitest 的假定时器，只替换 `setInterval`。CLI 的心跳超时只替换 `setTimeout`、`clearTimeout`，配合一个从不 ping 的简易后端。握手卡住也这样测：简易后端前面加 TCP 代理，丢掉后端发来的数据，101 到不了 CLI。不为测试加配置项。
  - 断线时停掉 watch：网关只把 watch 记在连接上，从外面看不到。用 `vi.spyOn` 盯住 pi-durable 对话实现类原型上的 `watch()`（从 `server.root` 取原型），拿到网关打开的句柄，断开连接以后看它的 `closed` 是不是以 `stopped` 结束。
  - 压缩：用 pi-durable 的默认设置触发。把假模型的上下文窗口设成 3 万，发几条约 1 万 token 的消息。
  - 存储出错：测试进程另开一个连接，拿住 tga.db 的写锁。后端提交时等 5 秒（pi-durable 的默认值）拿不到锁，就会报错。
  - 启动失败时不接着做上次的工作：先在回答进行中正常关闭，留下没答完的回答，再在被占用的端口上启动。监听和 `resume()` 的先后只差几毫秒，看模型有没有被请求测不稳定，所以用 `vi.spyOn` 盯住 pi-durable 的 Harness 实现类原型上的 `resume()`（从 `server.harness` 取原型），启动失败时它没被调用。
  - `--sandbox`：解析和报错在子进程里测，Linux 上测容器名不合规和启动信息里的容器名（启动时不检查容器，用一个不存在的名字就行），别的系统上测"只支持 Linux"；`sandboxProblem()` 另外直接测。
  - `tga serve` 和 `tga cli` 两个命令：在子进程里运行。`tga cli` 把主目录（`HOME`、`USERPROFILE`）指向临时目录；`--config` 的相对路径用子进程的工作目录（`cwd`）测。起子进程的用例都显式设 30 秒超时：全量并发跑时，子进程启动比单独跑慢 1 到 3 倍，vitest 默认的 5 秒不够。
  - CLI 的配置文件：几次写回同时开始时，完成的顺序碰巧也对，分辨不出排没排队。所以 `config-saver-queue.test.ts` 用 `vi.mock` 换掉 `writeAtomically`，让第一次写入慢一些，检查后一次在前一次写完以后才开始；单独一个文件，不影响其他测试。`idle()` 用写回后立即读文件测。`runUi()` 退出前等写回（`await saver.idle()`）没有测：界面只能在真终端里运行，要测就得另加模拟终端的依赖（开发者 2026-12-09 同意不测）。
  - 连不上的原因：连一个没有监听的端口；简易 HTTP 服务对升级请求回 503，再改成接受连接后马上正常关闭，原因沿用 503 那次的；心跳超时沿用上面的做法；之后连上时原因被清除。
  - 关闭时的半截请求：`net.connect` 只发请求行和一个请求头，然后关闭后端，检查几秒内关完、那个连接被断开。不改的话要等 Node 的请求头超时，用例会超时失败。
  - Exa 的连接超时：假 Exa 的 `holdInitialized` 让 initialized 通知一直不回应，超时用测试参数改短；检查同时等着的搜索都按超时出错、Exa 收到 DELETE、下一次搜索重新连接。
  - 后台报告的日志：`reportLine()` 用构造好的各种报告测。
  - 列出对话不写存储：先等回答的进度写入落定（最多推迟 1 秒），再在列出前后各用只读连接读一次 `durable_metadata` 的 `next_id`、`next_seq`，两者不变。
  - 切换对话时旧对话的推送：`connection.test.ts` 里有一个简易后端，可以扣住某个回应，等切换以后再放出旧对话的推送、`watch.end` 和补缺口结果，检查它们没有进入新视图。切换期间不收消息也这样测：扣住 `entries` 或 `create`，这时 `send()` 返回 false；切换完成后检查后端收到的每条 `submit` 的对话编号，包括断线后的重发。
  - 整屏重画：pi-tui 整屏重画时清屏连同滚动记录，会写出 `\x1b[3J`，数它就知道有没有整屏重画。排队区折叠用 20 行高的假终端测：排着 40 行的消息，回答流式更新几次，不该出现它。
  - 命令菜单、列表和添加框：用假终端打字、按键。它们是异步出现的，等它们出现在输出里再按下一个键。pi-tui 只写出变了的行，画面和上一次一样时什么都不写，所以要等的是每一步的新画面。
  - 换模型以后的回答：假模型有 faux-1、faux-2 两个，换成 faux-2 后发消息，看回答记的模型；正在回答时换，正在进行的回答仍是 faux-1。
  - 重新读取和添加以后，发给厂商的请求用了哪个模型、哪个密钥：`model-requests.test.ts` 在 127.0.0.1 上起一个假厂商，models.json 里的自定义厂商指向它；它记下每个请求的密钥和模型，一律回 401。
  - 改名替换 models.json 失败：`model-config-write-failure.test.ts` 用 `vi.mock` 换掉 `node:fs/promises` 的 `rename`，让它失败，检查临时文件已删掉、原文件没变。单独一个文件，不影响其他测试。TGA.md 的同一种情况在 `tga-md-write-failure.test.ts`，做法相同。这两个测试让 `rename` 一直失败，Windows 上先重试完才出错。
  - 残留的临时文件：`atomic-write.test.ts` 放好几个名字相近的文件，只有 `<文件名>.<UUID>.tmp` 被删；删不掉用同名的文件夹模拟（`rm` 不带 `recursive` 删不掉文件夹）。`serve.test.ts` 在启动前放好 models.json 和 TGA.md 的临时文件，启动以后它们不在了。数据目录的 0o700 和 models.json 的 0o600 一样，只在非 Windows 上测。
  - 改名时的重试：`atomic-write.test.ts` 也换掉 `rename`，测先失败几次再成功、一直失败、别的错误代号。重试只在 Windows 上做，测试里临时改 `process.platform`，在哪个平台上跑都测得到两种情况。另有一条只在 Windows 上跑：真的打开着目标文件，改名先失败，关掉以后重试成功。
  - 符号链接：`atomic-write.test.ts` 建一个指向别的目录、别的文件名的链接，测三种情况：写入以后链接还在，指向的文件已更新，两边都不留临时文件；链接指向的文件不存在时，照旧写给定的路径；清理残留时到指向的文件旁边去找。本机 Windows 没有权限建符号链接，这三条只在非 Windows 上跑。
  - 共用的小助手不经过后端直接测：`text.test.ts`（合并空白、数字数、截断）、`serial-queue.test.ts`（先后顺序、失败不挡后面的、`idle()`）、`storage.test.ts`（`scanAll()` 用假的"读一页"测：读到底、中途停下不再读后面的页、空页、出错原样抛出；`textOutput()`；`commitAborted` 用假的 runtime 测）、`abort.test.ts`（触发了抛"已中止"，没触发不抛）、`header-line.test.ts`（三种编号和九种 `requestId` 的写法，期望值写成字面的字符串，防止改了写法以后重启时把同一条再送一遍）。
  - 依赖方向：`dependencies.test.ts` 用正则扫 `src/` 下每个文件的引入（静态的、只引类型的、动态的 `import()`），按第 3 节的方向查四件事：扫得到已知的几处引用、四块之间的方向、`server/` 里模块的先后和每个模块都在表里、文件之间没有循环引用。没有用 Biome 的 `noRestrictedImports`：它能按目录禁止某几个路径，但"只能引排在前面的"要给二十多个模块各写一份禁止清单。
  - 密钥：添加成功和各种失败时，收集后端日志和回应，检查都不含密钥。
  - models.json 不是 UTF-8：模型名写成 GBK 编码的字节，其余是 ASCII（宽松解码时这份文件照样能读）。启动时拒绝、重新读取时报告问题并沿用旧配置、添加厂商时不写入且文件逐字节不变，三处都测。
  - 工具调用：假模型用 pi-ai 的 `fauxToolCall` 预设调用（回答的 `stopReason` 是 `toolUse`），工具真的经 pi-env 的守护进程、在临时数据目录的工作文件夹里执行。
  - 执行环境（`execution-env.test.ts`）：
    - 直接用 `openExecution()` 建一个，不经过后端。守护进程的进程号从 `env.connection.info()` 取，用 `process.kill(pid, 0)` 看它在不在。
    - 建执行环境时不访问守护进程：用 `vi.spyOn` 盯住 pi-env 的 `Connection` 原型上的 `info()`、`session()`、`request()`，它们没被调用。
    - 守护进程被结束以后：进程没了，连接要过一小会儿才知道，这期间发出的操作会出错，所以反复执行命令直到成功，再看进程号换了。
    - 后端关闭以后守护进程不在了：经后端执行一条命令，从盯住的 `info()` 的返回值里取进程号。
    - 后端被强行结束：在子进程里启动后端（`child-server.ts` 的 `bash` 选项让假模型先执行一条命令），等命令有了输出再强行结束，之后标记文件没有出现。
    - 出错说明里的原因（`lostReason()`）用构造好的说明测。写进日志的诊断输出（`logOutput()`）也直接测：带颜色序列、响铃和超长的行，看写出来的每一行。两个函数为此导出。
    - 普通的出错不能被改写成"执行环境不可用"：`tools.test.ts` 里读一个不存在的文件，出错说明是找不到文件。
    - 容器不可用：后端用一个不存在的容器名启动。有 Podman 的系统上是"没有这个容器"，没有 Podman 的系统上（比如 Windows）是 podman 启动不了，两种都算执行环境不可用，所以这一条在哪个系统上都跑。假模型在一轮里把七个工具都调用一遍，看哪些出错、哪些照常，本机没有建出工作文件夹。
  - 容器模式（`sandbox.test.ts`）：只在 Linux 上跑；没有 Podman 或没有构建镜像时，建容器失败，测试跟着失败，不跳过。
    - 夹具 `fixtures/sandbox.ts` 用 `deploy/sandbox/create.sh` 建一个名字随机的容器并启动，工作文件夹指向临时目录；整个测试文件共用这一个容器，每个用例开始前确保它在运行、清空工作文件夹，全部跑完后删掉。容器里的 root 对应跑测试的账户，所以里面建的文件测试进程读得到、删得掉。
    - 每个用例各起一个后端（`startTestServer({ sandbox })`），数据目录和容器的工作文件夹是两个不同的临时目录。
    - 隔离：往后端的数据目录里放一个带虚构密钥的 models.json，给后端进程设一个带随机值的环境变量，让假模型用 read 和 bash 去读它们、列进程、列环境变量，结果里都没有这些内容；对照是进程列表里有守护进程。
    - 接着读：假模型的回答写成函数，从上一个工具结果里取出全文文件名、完整输出的路径，再用 read 去读。
    - 容器停掉再启动：先执行一条命令让守护进程连上，再 `podman stop`，这时工具出错、web_search 照常、日志里有 Podman 的报错；`podman start` 以后下一条命令成功。
    - 浏览器不共用：新建第二个对话，两个对话的假模型先后用 agent-browser 打开标题不同的 `data:` 网页（不联网），再各取标题、关掉；最后等浏览器进程退出，数还剩几个（`pgrep` 的模式写成 `agent-browse[r]/browsers`，免得匹配到这条命令自己）。镜像里要有浏览器，所以 CI 每次构建镜像时都下载一次 Chrome。
  - 浏览器的会话名：`execution-env.test.ts` 在本机模式下让命令把看到的 `AGENT_BROWSER_SESSION` 写进文件，各平台都跑：两个对话各是 `tga-<编号>`，后端进程自己设了同名变量（`vi.stubEnv`）也一样；调用方自己传的同名变量优先。
  - 环境变量：测试进程里临时设几个虚构的变量，bash 用内置的 `export -p` 列出变量。不用 `env`：PATH 里可能有同名的脚本挡住它（比如 uv 放在 `~/.local/bin` 里的 env）。
  - 执行顺序：同一轮里先让 bash 慢慢写文件（`sleep 1`）、再读它，同时执行的话读会找不到文件。先写再用 bash 读测不出来：写文件比启动 bash 快得多。另外检查装好以后各工具的顺序、`executionMode` 和 `replay`：后端重启后重新执行由 pi-durable 负责，测试只检查网页工具声明了可以重跑，不真的在调用中途重启后端。
  - 超时和中止：命令过 2 秒会写一个标记文件；超时（1 秒）或中止以后再等 2.5 秒，标记文件没有出现，说明命令被结束了，不只是回答停了。中止前先等输出里出现 started，确保命令真的在运行。
  - 系统提示和时间标记：假模型的回答函数记下每次请求的消息，从系统消息的 `sections.environment` 取片段。时间的格式用固定的时区测（包括有夏令时的柏林），不依赖本机时区；和后端对比时用测试进程读到的系统时区，两者在同一个进程里。
  - 工具调用的显示：显示规则用构造好的条目和状态测；界面另有三条接真实后端，让假模型调用 bash、网页工具和 `edit_tga_md`，检查调用行、结果和出错原因。
  - TGA.md：
    - 注入和 `pi.system` 的条数：假模型记下每次请求的消息，按顺序重放系统消息的 `sections`（同名的原地替换、`null` 撤掉、撤掉后再加的排到最后，和 pi-durable 一样），看实际生效的片段和顺序；条数用对话的 `pi.system` 条目数。
    - 读不了：把 TGA.md 换成同名的文件夹，读的时候报 EISDIR；不是 UTF-8：写入 GBK 编码的字节，检查读的时候抛错，`edit_tga_md` 改写不了，文件的字节不变。
    - 匹配、上限和按行比较是不碰文件的纯函数，直接测；工具本身直接调用 `execute()`，用临时数据目录。没有变化时不写入：比较写入前后文件的编号（`ino`），改名替换会换成新文件。
    - 排队：同时发起两次修改，各加一行，两行都在。不排队时两次都先读到原来的内容，后写的覆盖先写的。
    - `edits` 为空：经过后端，由 pi-durable 按参数定义（`minItems: 1`）拦下，不交给工具执行。
  - 网页工具：测试不连外网，网站、Jina、Exa 都换成上面的本机假服务。超时用测试参数改成 1 秒以内。提取正文在线程里，`vi.mock` 管不到：`web-fetch-thread.test.ts` 用测试参数把线程里执行的文件换成一定抛错的 `fixtures/throwing-extract-thread.ts`；提取卡住用假网站的 `/deep`（1000 个没闭合的 `<div>`，Readability 要十几秒），超时用测试参数改短。一个主机名的几个地址都连不上：测试用的 DNS 解析给出 127.0.0.2 和 127.0.0.3（假网站只在 127.0.0.1 上监听），这依赖整个 127.0.0.0/8 都是回环地址，Windows 和 Linux 是这样。pi-mcp 自带的测试工具只有内存里的传输，碰不到 HTTP 状态和会话，所以假 Exa 用真的 HTTP 服务。
  - 控制序列：用户消息、回答、标题、出错原因等里面放 OSC 0、OSC 52、`\r` 等，检查显示出来不含这些序列，换行还在。终端支持超链接时，用 `PI_HYPERLINKS=1` 装成支持的终端。
  - 笔记（B-5）：
    - 不碰文件的部分直接测：`notes.test.ts` 测解析和写回（往返一致、认不出的行、手写的编号、改坏的来源行）、括号里的说明、时间；`search-index.test.ts` 测切词、BM25 和按字面查、加改删、删掉的原文不留在文件里（按字节查），以及几种要重建的情况（改 `meta`、`user_version`，写入不是数据库的字节）。
    - `memory.test.ts` 经过后端：假模型用 `fauxToolCall` 调用 `note`、`recall`，再读笔记文件和结果条目。同时执行的一轮（`recall`），结果条目按完成的先后写进对话，所以测试按回答里的调用编号把结果排回调用的顺序。来源的时间和测试进程的时钟比，落在调用前后的两个分钟之间。
    - 回答中途插进来的消息：假模型的第一个回答函数在返回工具调用之前，自己用 `submit`（`whenBusy: "steer"`）插一句，这句在这一轮工具执行完以后放进对话，下一个回答再调用 `note`。不靠 sleep 卡时间。
    - 两个对话同时记：两个对话的第一个回答函数都等到两边的请求都到了才返回（`Promise.withResolvers` 做的栅栏），两次 `note` 几乎同时执行。
    - 手工改：测试直接改笔记文件（改内容、删一条、加一条手写的，写成带 BOM 和 `\r\n` 的），之后看搜到的和写回的；后端停着时改、删掉或写坏 index.db，用同一个数据目录再启动一次。
    - 搜对话和看前后文（`history.test.ts`）：`snippet()` 直接测；经过后端时，在别的对话里调用 `recall`，结果和条目的编号、时间对比。思考（`fauxThinking`）、工具调用和结果、系统提示（TGA.md）、附上的笔记、压缩摘要里各放一个特别的词，搜不到；压缩照下面"压缩"的办法。后台补索引和测试里的提问谁先谁后不一定，看补索引的日志前先删掉 index.db，让它从头补。
    - 自动附上（`attach.test.ts`）：假模型的回答函数记下每次请求的消息，去掉时间标记以后看每条用户消息后面附了什么。重试用一个可以重试的出错回答（`stopReason: "error"`，说明是 overloaded），pi-durable 默认等 2 秒再请求；重启用同一个数据目录再启动一次；压缩照下面"压缩"的办法。"B-5 以前的消息"是先删掉附上记录、再重启。删笔记没清成记录的几种情况：读不了是把记录文件临时换成同名的文件夹，写不了在 `attach-write-failure.test.ts` 里把 `rename` 换成对 `attached/` 失败的版本。推送用两个协议客户端，一个在看这个对话、一个没在看。
    - CLI：附上的几行用构造好的状态测排列（紧接在用户消息下面）；连接什么时候问、推送和回应谁为准，用简易后端测（扣住回应、在此期间推送、断线重连）；界面另有一条接真实后端，模型先记一条，下一条消息附上它。pi-tui 只写出变了的行，附上的几行和状态栏的刷新交错写出，接真实后端的那条分开查每一行。
  - 记忆整理（B-10）：`dreaming.test.ts` 用假时钟和两个客户端核对首次启用、并发选择、对话起点、定时唤醒和重启。用 `observeCommits()` 检查起点与任务一起持久化，跨过多个唤醒点只重新安排一次。模型配置、命令、断线和界面沿用对应的测试文件。
  - `dreaming-extract.test.ts` 用临时数据库和假厂商核对提取请求、原话来源、压缩和分段、并发来信、错误处理以及提取后的文件和进度。
  - `dreaming-plan.test.ts` 核对相似分批、范围、分数门槛、去重、跨批更新、模型材料和失败处理。`dreaming-validate.test.ts` 核对笔记来源、归属和档案的编辑边界。
  - `dreaming-run.test.ts` 从定时唤醒跑到文件、来源、检索和简报，模拟手工修改、跨文件的中断、重启和次日续做。
  - 定时任务（B-6）：
    - 不碰 Harness 的部分直接测（`schedule-time.test.ts`）：cron 的检查、下一次、开头那行和去掉开头那行，时区都写明（夏令时用柏林的 2026-03-29 和 2026-10-25），不依赖本机时区。
    - `schedule.test.ts` 经过后端，后端用假时钟：假模型用 `fauxToolCall` 调用 `schedule`，拨钟让定时任务到点。后端按系统时区算时间，期望的时间也用测试进程读到的系统时区和 `cron.ts` 的函数算。建好以后先等任务睡下再拨钟。对话正忙：假模型的回答函数等测试放行才返回，放行以后先调用一次 `recall`，看这一轮做完、接着请求模型时，定时任务的消息有没有并进这次回答（排在后面的不该并进来）。取消只认定时任务：另一个对话的回答等着不返回，在提交里用 `tx.scanTasks()` 找出它正在运行的任务，拿这个编号去取消。Esc：回答函数等到这次请求的中止信号才返回（假模型拿到回答以后才看中止信号，不这样 `abort()` 会一直等）。停机：关掉后端，`jumpTo()` 跨过几次原定时间，用同一个数据目录和时钟再启动。自动附上不拿开头那行去搜：先建定时任务、再在别的对话里记两条全局笔记（一条只和开头那行的字对得上，一条和内容对得上），到点时看模型收到的消息后面附了哪条；先建再记，是为了建的那句话附不上这两条，否则它们在上下文里附过，到点时就不再附。
    - CLI 的两行和别的工具一样，用构造好的条目测（`render.test.ts`）；下次的时间按测试进程的系统时区算期望值，另外查一遍格式。
  - 后台命令（B-7）：
    - 不碰 Harness 的部分直接测（`background-text.test.ts`）：用时、命令合成一行、输出的最后一段、四种消息、包装脚本、文件放在哪、`bashPlan()` 的前台和后台、改装后的参数和说明（`bashWrap()` 两种 `background` 都建）、前台超时多出的那句，时区写明。
    - `background.test.ts` 经过后端，命令真的在本机模式的执行环境里跑，用进程组，所以只在 Linux 上跑（`describe.runIf`），Windows 上跳过。用真的时钟和短命令（几秒）。文件夹按数据目录分开（`backgroundDir()`），测试结束时删掉。对话正忙：同一轮里先起一条 1 秒的后台命令、再跑一条 4 秒的前台命令，看后台命令的消息并进这一轮。停止：假模型的回答函数从上一个工具结果里取出停止命令，先等 1 秒再执行（工具返回时 `.pid` 可能还没写）。重启：关掉后端再用同一个数据目录启动；"重启前已经跑完"是关掉以后补写 `.exit`；直接结束后端进程用子进程里的后端（`child-server.ts` 的 `bashBackground`），再在测试进程里启动。输出的最后一段用一个字母加 3000 个汉字测：从末尾往前读时开头落在汉字中间，最后一段正好 2000 个字；再用 1000 个汉字加 1500 个改颜色的序列测：去掉控制序列以后不到 2000 个字，开头也没有被截开的半个字。上限的出错说明里放一条很长的命令，看截到 60 个字。
  - 子 agent（B-7）：
    - 不碰 Harness 的部分直接测（`subagent-text.test.ts`）：编号、开头的写法、三种送回的消息（含提示行、2 万字的截断、空回答；提示的措辞在测试里写死）、子 agent 的说明、没被回答的原因、回答条目的文字。子对话里 bash 的限制在 `background-text.test.ts` 里用带着 `main` 的 `WorkspaceEnv`（只新建对象，不启动守护进程）测。
    - CLI 上后台 bash 和 `subagent` 的调用行、结果行（含正在运行、出错）用构造好的条目和状态测（`render.test.ts`）。C-1 的 `worker` 调用行和备注、回报的三种条目也是（时间按测试进程的系统时区算期望值）；`/list` 的标题在 `conversations.test.ts`、`/tasks` 的组头在 `tasks.test.ts` 经过后端测，Router 起的标题直接写进 `tga.worker` 造出来。
    - `subagent.test.ts` 经过后端：主对话和子对话共用一个假模型，回答函数（`Router`）按最后一条消息里的指令回答（派、发、停、问、慢、等、错、长……），子对话靠消息内容走到不同的分支；"等:"把回答挂住，直到请求被中止（停下、到点、后端关闭），用来让子 agent 一直在干活。时限和模型请求的重试用假时钟拨；"慢:"让子 agent 先说一句再 sleep 几秒（真的进程），用来测正在执行工具时的停下、插话、到点和重启；"睡:"什么都不说就 sleep，测到点时不拿这条消息以前的回答充当最后说的话。主对话正忙用"派后睡:"：同一步里派一个马上能答完的子 agent、再前台 sleep 4 秒，看回答并进这一轮。重启是关掉后端再用同一个数据目录和时钟启动，新的假模型装上同一个回答函数；跨过截止时间的那条，子 agent 收到"工具被打断"的结果时挂住，等送信任务停下它，结果才确定。子对话里的后台命令只在 Linux 上测。缺参数、超时不对这类出错，用"调用:<JSON>"让假模型照原样调用。上限、去掉的工具在测试里写死，不用产品代码的常量（常量改错了测试也跟着变，测不出来）。容器模式的子对话路径在 `execution-env.test.ts` 里只建执行环境对象测，不起容器。
  - 用量（B-8）：
    - 状态栏的用量、出错后排着的提示、token 和费用的写法，用构造好的状态测（`render.test.ts`）；`/usage` 面板的各行（`usage-panel.test.ts`：对齐、排序、价格未知、命中率）和只读面板（`info-panel.test.ts`：截断、翻页、关掉）直接测。
    - `usage.test.ts` 经过后端：两个对话各回答一次，合计等于两本账加起来，再问一次结果不变。`subagent.test.ts` 里另有一条：子 agent 的用量只在子对话的账本上，合计里两个都有。假模型按提示估算 token 数，费用都是 0。
    - 界面用假连接测 `/usage` 打开面板、各块的先后、Esc 只关面板、读取失败时不打开（`app.test.ts`）。
  - 任务状态（B-8）：
    - `/tasks` 面板的各行（`tasks-panel.test.ts`：分组、三种行、时间和用时、对齐、空的时候、去掉控制序列）直接测；时间按这台电脑的时区写，期望值用同一个 `localTimeText()` 算。
    - `tasks.test.ts` 经过后端：
      - 假模型按消息里的指令调用 `schedule`、`subagent` 和后台的 bash，回答函数和 `subagent.test.ts` 的同一个思路。
      - 经网关的 `tasks` 请求，看分组、组的先后、组里的先后和每项的字段；取消、停下、答完的不列。
      - 输入故意写成能看出差别的：先建下次晚的定时任务；内容带换行、连续的空格，超过 200 个字；子 agent 的消息超过 30 个字；先派的子 agent 后收到消息。
      - 用假时钟，看之前把钟拨走几分钟，开始的时间和 `now` 才分得开。
      - 后台命令只在 Linux 上测，用真的时钟和不是默认值的时限。
    - 界面用假连接测 `/tasks` 打开面板、Esc 只关面板、空的时候、读取失败时不打开；两个命令进输入框历史；读取期间打开了别的面板，读回来不换掉它（`app.test.ts`）。
    - 连接层的 `usage()`、`tasks()`：内容和后端给的一致、成功时清除失败原因、没连上时的提示（`connection.test.ts`）。
  - skill（B-9）：
    - `skills.test.ts`：`parseSkill()` 直接喂字节测（BOM 和 `\r\n`、名字的几种警告、截断、64 KiB 截在半行、开头那段和正文里不合法的 UTF-8、YAML 的行号、没有 description 的几种）；`Skills` 在临时数据目录上测，片段的文字直接测。
    - 链接：文件夹是链接的那条，Windows 上用目录联接（不用管理员权限），各平台都跑；SKILL.md 是链接的那条要能建指向文件的链接，Windows 没开开发者模式时跳过（`it.runIf`）。读不了 SKILL.md 用 `chmod 000` 造，Windows 上和以 root 跑时做不到，跳过。
    - `vi.mock` 换掉 `node:fs/promises` 里的三个函数，单独一个文件，不影响其他测试：
      - `open` 照常打开、只多数一次，看没变时不再打开、改了以后打开；缓存认的"样子"另有一条用例：两次写一样长的内容，修改时间都设成同一个整秒，只剩改属性的时间不同。
      - `lstat` 遇到登记过的路径时去看另一个普通文件，模拟"看过以后、打开之前被调包"：SKILL.md 其实是链接时打开报 ELOOP，其实是文件夹、命名管道（`mkfifo` 建）时打开以后查出不是普通文件。命名管道那条要是打开卡住了，测试结束时以写的方式打开一次放它过去，测试进程才退得掉。只在 Linux 上跑。
      - `readdir` 能把结果倒过来，看目录是自己排的序。
    - 上限（64 KiB、1024、64）在测试里写死，不用产品代码的常量：常量改错了，测试跟着变就测不出来。
    - `system-prompt.test.ts` 经过后端：系统消息里有片段 `skills`，放进一个 skill 以后多一条 `pi.system`，只改正文不多；本机模式运行环境的例外。`subagent.test.ts`：子对话也有这个片段，运行环境那句以主对话的工作文件夹为界、放过 skill 文件夹。
    - 容器模式（`sandbox.test.ts`）：测试的数据目录和容器的工作文件夹本来是两个临时目录，启动前（`startTestServer()` 的 `prepare`）用一个链接把数据目录的 `workspace` 指到容器的工作文件夹，模拟服务器上的绑定挂载；启动时写进的内置 skill 在容器里看得到，目录里写的是 `/workspace/skills/…`，假模型用 read 读 SKILL.md、用 bash 跑它带的脚本。
    - 内置的 skill（`skills-builtin.test.ts`）：仓库里正好两个文件夹、两本手册本身能加载、片段的说明提到的名字一致；`writeBuiltinSkills()` 在临时数据目录上测新建、覆盖（多出来的文件删掉，别的 skill 不动）、被换成链接（Windows 上用目录联接）和文件；写不进用一个占着 skill 文件夹位置的文件造，经过后端测照常启动、照常回答。
  - 源码文本：`source-text.test.ts` 按字节检查 `src/` 和 `test/` 的 .ts 文件里没有 U+FEFF 字符本身。它在编辑器和 diff 里看不见，要写成转义；AI 工具的参数里写的转义，有时会被转成字符本身。
  - 改错检查：阶段收尾时，把这个阶段的产品代码一处一处故意改错，看测试能不能发现。改错写成精确替换放在临时脚本里，每处只跑相关的测试，跑完立即恢复原文；先在没改过的代码上跑一遍对照。在 Windows 上，脚本里的路径盘符要大写，小写时 vitest 认不出测试文件，一个测试也不跑，退出码照样是 1，看上去像是"发现了"。
- 真实终端里的显示、中文输入法和按键，由开发者手动验证。
