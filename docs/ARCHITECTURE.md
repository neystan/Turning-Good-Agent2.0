# 架构说明

本文写代码怎么组织：各模块和文件管什么、依赖方向、要一直保持的约束、依赖包和工具链、测试方法。产品行为见 [SPEC.md](./SPEC.md)，取舍的理由见 [DECISIONS.md](./DECISIONS.md)。文件的职责有变化时，同步改本文。

## 1. 总览

```
tga cli（开发者的终端）
  cli/ui           pi-tui 界面：显示对话，读按键
      ↑ 状态     ↓ 发送、中止
  cli/connection   连接与同步：请求配对、心跳、重连、重发、补缺口
      ⇅ 一条 WebSocket，消息格式定义在 protocol/
tga serve（后端进程，只监听 127.0.0.1）
  server/gateway   握手检查、心跳、连接、分发请求、推送
      ↓ 请求     ↑ watch 的视图和增量
  server/handlers  watch / unwatch / submit / abort / entries
      ↓
  pi-durable 的 Harness（根对话）→ tga.db（SQLite）
```

- 内核是 pi-durable 1.5.0：对话、条目、run、排队、中止、自动压缩、重启后接着做，都由它完成。TGA 只做外围：进程和数据目录、模型配置、网络、界面。
- 同步用 pi-durable 为远程客户端设计的 watch：后端把对话视图（最近的条目窗口和状态文档）和之后的增量原样转发；CLI 用 chord 的 `applyImmutable` 维护本地副本，再交给 pi-durable 的 `ConversationTranscript` 拼出完整的对话。断线后从断开处重新 watch，缺口用 `entries` 补。
- 一个 tga.db 只能由一个后端进程打开，单实例锁保证这一点。

## 2. 代码地图

```
src/
├─ main.ts
├─ protocol/messages.ts
├─ server/   serve.ts  startup-error.ts  data-dir.ts  models.ts  harness.ts  gateway.ts  handlers.ts
└─ cli/      cli.ts  config.ts  connection.ts  ui/app.ts  ui/render.ts
test/
├─ *.test.ts
└─ fixtures/
```

**入口和协议**

- `main.ts`：tga 的入口，按子命令分发；`serve` 和 `cli` 的模块按需加载，`tga --help` 不加载后端的依赖。第一行是 `#!/usr/bin/env -S node --disable-warning=ExperimentalWarning`，用来关掉 node:sqlite 的实验性警告：`npm link` 生成的包装脚本会带上这个参数，直接用 `node src/main.ts` 运行时不经过这一行。
- `protocol/messages.ts`：前后端共用的消息格式。
  - 请求用 pi-schema 描述；`parseRequest()` 解析并校验一帧文字，失败时给出"字段位置：原因"。
  - 回应和推送只有类型，内容是 pi-durable 的类型，用 `import type` 引入。
  - 另外还有错误码 `ErrorCode` 和单条消息的上限 `MAX_MESSAGE_BYTES`。

**后端（server/）**

- `serve.ts`：
  - `startServer()` 按顺序启动后端，返回端口、Harness、根对话、令牌、`failed`（存储出错时完成）和 `close()`。`tga serve` 和测试都用它，测试可以直接传入假模型。
  - `close()` 由 `closer()` 生成，重复调用返回同一个结果。
  - `serveCommand()` 是 `tga serve`：解析参数，打印启动信息，等 Ctrl+C 或存储出错，然后关闭。
  - `reportLine()` 把 pi-durable 的后台报告写成一行日志。
- `startup-error.ts`：`StartupError`，表示预料之中的启动失败，只打印说明。
- `data-dir.ts`：
  - `acquireLock()` 在 `server.lock` 上用 SQLite 的排他锁（`PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE`）实现单实例。进程被强行结束时，操作系统立即释放这个锁。
  - `loadOrCreateToken()` 读写令牌。
- `models.ts`：`loadModels()` 读取并校验 models.json，构建 pi-ai 的 `Models`。
  - 所有密钥放进 `InMemoryCredentialStore`。
  - 内置厂商从 `builtinProviders()` 里取。
  - 其他厂商用 `createProvider()` 加 `openAICompletionsApi()` 注册；认证用环境变量列表为空的 `envApiKeyAuth`，只从凭据存储取密钥。
  - 只注册文件里出现的厂商。
- `harness.ts`：
  - `openHarness()` 用 `openNodeSqliteStorage` 打开 tga.db，再调 `Harness.open()`：不装扩展，传入 `onReport`。之后调 `resume()`。
  - `ensureRootConversation()` 调用 `harness.root()`。根对话已存在时，pi-durable 忽略传入的模型。
- `gateway.ts`：`startGateway()` 用 `http.createServer()` 加 `ws` 的 `WebSocketServer({ noServer: true })`。
  - 在 `upgrade` 事件里做握手检查。
  - 每个连接记住是否回应了心跳、开着哪些 watch。
  - 每帧交给 `parseRequest()` 和处理函数。
  - 用 `track()` 登记正在进行的工作，关闭时等它们做完，最多 5 秒。
- `handlers.ts`：`handleRequest()` 处理五种请求，恰好回一条 `result`；`watch()` 负责推送的顺序。它只通过 `Peer`（发送、watch 表、登记工作）接触连接，不依赖 ws。

**CLI（cli/）**

- `cli.ts`：`cliCommand()` 是 `tga cli`：解析参数，读配置，检查是否在终端里，再由 `runUi()` 打开连接和界面。退出时，先读掉残留输入、恢复终端，再关闭连接，然后调 `process.exit(0)`（pi-coding-agent 也这样），不让残留的句柄把进程挂住。
- `config.ts`：`loadCliConfig()` 读写 `cli/config.json`，从本机后端复制令牌。目录和令牌路径由调用方传入，测试用临时目录。
- `connection.ts`：`openConnection()` 返回 `Connection`，有 `state`、`send()`、`abort()`、`close()` 四个成员。
  - 状态每次变化都换一个新对象，并调用 `onChange`。
  - 内部负责：请求编号配对、心跳超时、重连间隔（`reconnectDelay()`）、按输入顺序逐条发送（`flush()`）、本地视图和 `ConversationTranscript`、补缺口（`fillGaps()`）、发送前检查大小（`MAX_TEXT_BYTES`）。
  - 不依赖 pi-tui。
- `ui/app.ts`：`startApp()` 在 pi-tui 的 `TuiMainScreen` 上搭界面。
  - 从上到下依次是：对话内容、正在生成的回答、排队和待发的消息、状态栏、输入框。
  - 条目组件按条目编号缓存，只给新条目建组件。
  - 按键监听在输入框之前处理 Esc 和 Ctrl+C。
  - 没发出去的消息，按粘贴的方式放回输入框。
- `ui/render.ts`：显示规则，只把数据变成 pi-tui 的组件或文字，不碰终端。
  - `entryView()`：条目。
  - `AnswerView`：回答。可以反复 `update()`，复用已有的 Markdown 组件。
  - `liveAnswer()`、`queueText()`、`statusText()`：正在生成的回答、排队和待发的消息、状态栏。
  - 16 色的主题。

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
- 日志和错误信息不带令牌、密钥和对话内容。配置文件的报错只说位置和原因，不带值；JSON 语法错误只给行号和列号。
- CLI 重发消息时 `requestId` 不变，由 pi-durable 去重。CLI 不发 `unwatch`。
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
  - `test-server.ts`：在本进程里用假模型启动后端，测试结束时关闭后端、删除目录。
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
- 真实终端里的显示、中文输入法和按键，由开发者手动验证。
