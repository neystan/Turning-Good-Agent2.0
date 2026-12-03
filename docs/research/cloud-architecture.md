# 云端架构调研：Router 与 worker 的部署、通信和传输层

调研目的：开发者要求 TGA 的后端上云，worker 和 Router 都是云端的 agent；CLI 以及以后的其他渠道只是远程连接云端、收发消息的窗口，各渠道看到的内容一样，各自选择当前对话。本文整理成熟产品、框架和协议在三个问题上的做法：Router 与 worker 怎么部署，它们之间怎么派发和汇报，客户端和云端之间怎么传输。阶段 A 的前后端接口要参考这些事实来定。本文只记录事实，不包含 TGA 的设计决定；涉及 TGA 的内容集中在第 8 节，只列问题。

范围：

- 本地已有的调研：[super-agent.md](./super-agent.md)、[claude-projects-always-on.md](./claude-projects-always-on.md)、[pi-durable.md](./pi-durable.md)；pi-durable 1.5.0 的 README、规范（`docs/spec.md`）和源码。
- 产品与框架：OpenAI dots、Cloudflare Agents（含 PiHarness）、LangSmith Agent Server（LangGraph 的部署服务）、Letta、OpenAI Responses API 的后台模式。
- 协议：MCP 的 Streamable HTTP 传输、A2A、AG-UI。
- 不包括：OpenClaw、Hermes（开发者要求先不看）；服务器放在国内还是海外（另行讨论）。

方法：以官方文档和规范为准。dots 的内部做法官方没有披露，另用了两篇新闻报道，引用时注明。有几个长页面只拿到了自动摘要，用到摘要的地方注明"（摘要）"，这些内容没有逐字核对。pi-durable 以本地 v1.5.0 的代码和文档为准。引用原文只取短句。调研时间 2026-12-03。

> 状态：初稿，待开发者审阅。

---

## 1. 速览

### 1.1 一个入口、多个干活的会话

| 产品或框架 | 用户面对什么 | 实际干活的单位 | 部署形态 | 结果怎么回到用户 |
|---|---|---|---|---|
| Super-agent 原型 | 一个主 Session（Router） | 每个工单一个执行器会话（worker） | 一个进程、一个 SQLite 文件 | 执行器用工具向主 Session 报告，由主 Session 统一回复 |
| Claude Projects 改版 | 主项目对话里的协调者 | thread，每个是一个 Claude Code 云端会话 | 云端 | 协调者主动检查和汇总；用户也可以直接进入 thread |
| OpenAI dots | 一个 dot，"a single conversation" | 官方未披露 | 每个 dot 有自己的云电脑和浏览器 | dot 主动发消息报告进度、提问 |
| Cloudflare Agents | 每个 agent 一个 Durable Object | 子 agent 也是 Durable Object（摘要） | Workers + Durable Object | 用 typed RPC 调用子 agent（摘要） |
| Letta | 一个有状态 agent | 同一个 agent 下可以开多个 conversation 并行 | 登录 Letta 账号时备份到云端，否则只存在本地磁盘 | 本次没有读到多 agent 的部分 |
| pi-durable 1.5.0 | 库本身不规定 | 同一个存储里的多个会话；持久子代理 | 一个存储同一时刻只能由一个进程持有 | 子代理的回答作为 follow-up 输入投回父会话（示例 22） |

### 1.2 运行中的输出怎么送到客户端、断线怎么续

| 方案 | 连接方式 | 断线后怎么续 | 多个客户端 |
|---|---|---|---|
| MCP Streamable HTTP | POST 发消息，响应可以是 SSE 流；GET 打开服务器推送流 | SSE 事件带 id，客户端用 Last-Event-ID 续传，只重放断开的那条流 | 规范没有涉及 |
| LangSmith Agent Server | REST 加长连接流 | thread 流支持 Last-Event-ID，传 "-" 从头重放；加入单个 run 的流时，之前的输出收不到 | 可以按 thread_id、run_id 加入正在进行的流；没有说明多个客户端同时加入的情况 |
| OpenAI Responses 后台模式 | HTTP 流 | 用最后一个事件的 sequence_number 作 starting_after | 页面未说明 |
| Letta 后台模式 | HTTP 流 | 用 seq_id 作 starting_after；可以列出活跃的 run | 可以接上其他实例启动的流 |
| Cloudflare AIChatAgent | WebSocket | 流式块缓冲在 SQLite 里，重连后补发再接实时流 | 消息广播给所有连接的客户端 |
| A2A | JSON-RPC、gRPC 或 REST；流式用 SSE | SubscribeToTask 重新订阅，第一条事件是任务当前状态；也可以用 webhook 推送 | 同一个任务可以有多条并发流（摘要） |
| AG-UI | 不规定（SSE、WebSocket、webhook 等） | 没有定义续传机制；MESSAGES_SNAPSHOT 可用于断线后同步 | 页面未说明 |
| pi-durable 的 watch | 不提供网络层，由宿主转发 | 重连时从当前视图开始，不重放；客户端转录补回窗口内漏掉的条目，其余标为缺口按页补取 | 每个 watch 有自己的窗口 |

---

## 2. Router 与 worker 的部署

### 2.1 Super-agent

详见 [super-agent.md](./super-agent.md) 2.2、2.4、2.5、3.7、3.8 节。

- 文章把"维护全局连续性"和"高并发执行"分成两层。Router 层是单个常驻 LLM Session，处理所有人类交互和任务分派，不执行具体任务；Worker 层的每个会话上下文隔离、有完整的执行工具。
- Worker 不直接与人交互，向 Router 报告，由 Router 统一回复用户；同层 Worker 一般不直接通信。
- 个人助理场景：前端单个聊天页面保持连续，底层为每个话题分配一个 Worker。
- Router 推理期间到达的事件在下一轮合并处理。作者认为单个常驻 Router Session 不容易成为瓶颈；规模更大时可以多级过滤或水平切分。
- 原型的部署：一个 dsh profile、一个进程（在 tmux 里运行）。Store 是一个 SQLite 文件，打开前先获取目录锁，防止第二个进程写同一份状态。Engine 是 Trigger、工单、派工等的唯一写入者，外部工作进入持久的副作用队列（Effects），在事务提交后执行。管理 HTTP API 只接受本机地址。
- 原型的派发与汇报：主 Session 用应用工具管理工单；执行器只有 6 个应用工具（读取、确认、报告、标记 Thread 无关、跟随 Thread、交回 Trigger），没有向人提问或给其他会话发消息的工具。
- 文章 2.5 节：agent loop 放进云端无状态容器，会话状态存进数据库；执行环境留在原地，客户端只部署一个轻量守护进程执行命令（BYOM）。

### 2.2 Claude Projects 改版与 always-on 文章

详见 [claude-projects-always-on.md](./claude-projects-always-on.md)。

- Projects：主项目对话里的协调者把工作分给新的或已有的 thread；"each thread is a Claude Code cloud session working on its own branch and copy of the repo"。用户可以在主对话里引导，也可以直接进入某个 thread。thread 共享项目记忆和资料库；用户离开后工作继续。
- always-on：收件箱是事实来源；"An inbox should only have one active worker at a time."；需要更多并行时拆分收件箱。需要确认的工具调用的处理方式是：结束本次 run，问用户，收到答复事件后恢复。
- 托管版（Claude Managed Agents，测试版）把 harness、沙箱和 session 日志分开，harness 出错后可以从最后一个事件恢复。

### 2.3 OpenAI dots

- 现在从一个 "primary dot" 开始；"Over time, we envision teams of dots working together on your behalf."（官方）
- 一个 dot 可以同时推进多个项目，用户不断交给它新任务，"without having to juggle separate threads"（官方）。TechCrunch 引用 OpenAI 的 Embiricos："it's an entity and it's a single conversation, not many different conversations."
- dot "using their own cloud computer, their own browser, and the apps you've connected"，用户可以随时打开 dot 的电脑查看；经过授权也能使用用户的笔记本（官方）。
- 用户不在时，dot 做 "proactive research"，这时的工具被限制为只读（官方）。也有事件触发的例子，如 Slack 里出现 bug 后立刻开始调查（官方）。TechCrunch 引用 Embiricos 的话："On a cadence, it will think about what it knows about you..."
- 三篇资料都没有披露内部架构：编排方式、有没有子 agent、调度器、记忆存储、云电脑的实现。

### 2.4 Cloudflare Agents

- "Each agent is a Durable Object, and routing sends each request to the right one."；每个 agent 有 "a durable identity, local SQL storage, real-time connections, scheduled work, and recoverable execution."（概览页）
- agent 之间：子 agent 也是 Durable Object，有独立存储，用 typed RPC 调用；agent 也可以当作流式工具使用（摘要，相关页面没有读）。
- 官方提供基于 pi-durable 的 PiHarness，见第 6 节。

### 2.5 Letta

- "A stateful agent is a persistent AI identity with its own memory, model configuration, tools, and message history."，用户可以 "across sessions, computers, and interfaces" 回到同一个 agent。
- 存储："When you sign in with Letta, your agents are backed up to the cloud"；没有 Letta 账号时只存在本地磁盘。页面没有写用什么数据库。
- 三个概念："An agent is the persistent entity with memory. A conversation is a thread on that agent. A session is the active connection."；"Use separate conversations when you want parallel threads with the same identity and memory."
- 多个 agent 共享记忆：共享记忆是一个 Git 仓库，agent 提交并推送，其他 agent 拉取；要求 agent 托管在 Letta 云端。旧版的"共享记忆块"建议迁移到共享记忆仓库。
- agent 之间互相发消息的方式本次没有读到：多 agent 页面的链接打开的是文档首页。

### 2.6 A2A

- 定位："facilitate communication and interoperability between independent, potentially opaque AI agent systems"，agent 之间协作 "without needing access to each other's internal state, memory, or tools."
- 基本对象：Agent Card（发布在 `/.well-known/agent-card.json`，声明接口、能力和认证方式）、Task（有 id、contextId 和状态）、Message、Part、Artifact。contextId 把相关的 Task 和 Message 归成一个对话。
- 任务状态：SUBMITTED、WORKING、INPUT_REQUIRED、AUTH_REQUIRED、COMPLETED、FAILED、CANCELED、REJECTED，后四个是终态（终态的划分出自摘要）。需要用户补充信息时进入 INPUT_REQUIRED，客户端用同一个 taskId 回复。

### 2.7 pi-durable 1.5.0 已有的能力

- 一个存储同一时刻只能由一个进程持有："One process owns a storage at a time; there is no cross-process locking."（README）只做展示的进程用 `readOnly` 打开，所有写入和会运行任务的调用都会被拒绝。
- 一个存储里可以有多个会话：根会话、fork、由任务拥有的子会话。
- 持久子代理（示例 `test/examples/22-subagent-background.ts`）：一个 subagent 工具负责创建、发消息（steer 或 follow-up）、等待、停止和列出子代理。每个子会话由后台 anchor 任务拥有，父会话的 Esc 和空闲等待不影响它。每条消息由后台 reporter 任务投递，回答到达后作为 follow-up 输入投回父会话；request ID 保证重启后不会重复发送或重复汇报。
- 每个会话的执行环境：Harness 的 `env` 选项在每次工具调用时按会话构建执行环境，参数是会话 ID、agent 的 cwd 和已提交的读取。README："one function serves a directory per conversation or a container per conversation"（示例 `28-sandbox-per-conversation.ts`）。README 还提到 pi-env 有 `RemoteExecutionEnv`；本地检出不含 pi-env，没有读源码。
- 宿主需要自己做的部分（渠道与界面、多进程或多机器的划分、用户与权限等）见 [pi-durable.md](./pi-durable.md) 第 11 节。

---

## 3. 忙碌时又来新消息

| 做法 | 出处 | 行为 |
|---|---|---|
| follow-up（默认） | pi-durable | 进入会话的收件箱（`docs["pi.inbox"]`），当前 run 回答后开始下一次 run |
| steer | pi-durable | 在当前这一轮工具调用之后并入正在进行的 run |
| `whenIdle: "reject"` | pi-durable | 会话空闲时拒绝，不会自己开始一次 run |
| 写入（write） | pi-durable | 只带 kind 和 data、不改变模型所见内容的写入立刻追加，不排队；改变模型所见内容的写入像 steer 一样等下一个边界 |
| enqueue（默认） | LangSmith | 排队，当前 run 结束后依次执行 |
| reject | LangSmith | 当前 run 进行中时拒绝新的 run |
| interrupt | LangSmith | 停下当前 run，保留已有进度，插入新输入后继续 |
| rollback | LangSmith | 停下当前 run，撤销本次 run 的全部进度（包括最初的输入），把新输入当作新的 run |
| 排队 | Letta | "Messages you send() while a turn is active are queued by the runtime, not dropped"；流里可能出现 queue_update 事件 |
| 三种处理 | always-on 文章 | 排到下一次 run、并入当前 run、中断后重新开始；短时间内连续到达的消息合并成一次 run |
| 合并成批 | Super-agent | Router 推理期间到达的事件在下一轮一起处理 |

- pi-durable 的 `abort()` 撤回排队的输入（排队的写入保留），中止当前所有任务。`settings.afterFailedRun` 决定 run 失败后排在后面的输入怎么办：等下一条输入到来、继续执行，或者撤回。
- LangSmith 的 double texting 是 LangSmith Agent Server 的功能，不是开源 LangGraph 的。

---

## 4. 客户端与云端之间的传输

### 4.1 MCP Streamable HTTP（规范 2025-11-25）

- 服务器提供一个同时支持 POST 和 GET 的端点。客户端每条消息发一个 POST，Accept 头同时列出 `application/json` 和 `text/event-stream`；服务器对请求要么回一个 JSON，要么回 SSE 流。客户端可以用 GET 打开一条由服务器推送消息的 SSE 流。
- 续传：服务器可以给 SSE 事件加 id，同一会话内所有流的 id 全局唯一。客户端用 GET 加 Last-Event-ID 续传；服务器可以重放断开那条流上之后的消息，但 "MUST NOT replay messages that would have been delivered on a different stream."
- 断开连接 "SHOULD NOT be interpreted as the client cancelling its request"；要取消，客户端显式发取消通知。
- 会话：初始化时服务器可以分配 MCP-Session-Id，客户端之后每个请求都带上。服务器可以随时结束会话，之后对这个 id 回 404，客户端必须重新初始化。
- 安全：服务器必须校验 Origin 头，防止 DNS rebinding；在本机运行时只绑定 127.0.0.1；"Servers SHOULD implement proper authentication for all connections."

### 4.2 LangSmith Agent Server

- 加入正在进行的后台 run：`client.runs.join_stream(thread_id, run_id)`，REST 为 `GET /threads/{thread_id}/runs/{run_id}/stream`。"output is not buffered, so any output produced before joining will not be received."
- 加入一个 thread 的所有 run：`GET /threads/{thread_id}/stream`。这条连接一直保持，不像 run 的流那样在 run 结束时关闭。
- "Thread streams support resumability via the Last-Event-ID header."；传 "-" 从头重放。文档只说 thread 流支持续传，没说单个 run 的流是否支持。
- 文档没有明说客户端断开后 run 会继续执行，也没写传输用的是 SSE。

### 4.3 OpenAI Responses 后台模式

- 用途："run long-running Responses API requests asynchronously, including multi-step agent runs."。设 `background: true` 开启，之后轮询状态（queued、in_progress 时继续轮询），也可以订阅完成事件的 webhook。`POST /v1/responses/{id}/cancel` 取消，重复取消是幂等的。
- 流式与续传："If the connection drops, resume the stream by passing the last event's sequence_number as starting_after."，例如 `GET /v1/responses/{id}?stream=true&starting_after=42`。记录游标时跳过 keepalive 事件。"You can't stream a response later if it was created without streaming."
- 存储："Background mode temporarily stores response data even when you set store to false or use Zero Data Retention."；页面没有写保存多久。

### 4.4 Letta

- 后台模式（旧版 V1 SDK 文档）"decouples agent execution from your client connection"，结果写入持久存储，客户端可以 "reconnect and resume from any point"。
- 每个块带 run_id 和 seq_id；续传用 `GET /v1/runs/{run_id}/stream` 加 `starting_after`。`GET /v1/runs/active` 可以找到活跃的 run，用于重启后接续，或者 "Pick up streams started by other instances"。
- 需要人工批准时流暂停，批准作为新的后台流发出（新的 run_id）。
- 普通流式 "does not support resuming a disconnected stream/request"；文档建议 3–10 分钟以上的操作用后台模式。
- 新版 Agent SDK 文档："The SDK does not replay events missed while disconnected."，重连后用 `listMessages()` 或 `bootstrapState()` 对账。发送失败时 "do not blindly retry"，因为消息可能已经到达。

### 4.5 Cloudflare Agents

- 客户端用 WebSocket 连接 agent；"messages broadcast to all connected clients via WebSocket"。发起请求的客户端收到流式块，其他客户端在最终消息持久化后收到完整消息（摘要）。
- 续流（Agents SDK v0.2.24，2025-11-26）："allowing clients to reconnect and continue receiving streamed responses without losing data"；"AIChatAgent uses SQLite for message persistence and stream chunk buffering"。重连时先补发缓冲的块，再接实时流（摘要）。
- 续流只处理客户端断线，"does not cover Durable Object eviction"。对象被驱逐时，"A mid-stream Durable Object eviction permanently severs the LLM connection."；每轮对话包在 `runFiber()` 里，fiber 记录留在 SQLite 中，下次激活时用缓冲的块重建部分回答并调用 `onChatRecovery`，默认持久化部分回答并接着上一轮继续。

### 4.6 A2A

- 三种绑定：JSON-RPC 2.0 over HTTP(S)、gRPC、HTTP+JSON/REST（摘要）。流式消息返回 `text/event-stream`，事件有 task、artifactUpdate、statusUpdate。
- 断线后用 SubscribeToTask 重新订阅一个未结束的任务，第一条事件必须是任务当前状态（摘要）。没有打开流的客户端 "risks missing Task updates"，应当重新订阅、注册 webhook 或用 GetTask 轮询。
- webhook 推送：客户端在配置里给出 URL 和认证方式，agent 至少投递一次，客户端要能处理重复投递（摘要）。

### 4.7 AG-UI

- 定位："an open, lightweight, event-based protocol that standardizes how AI agents connect to user-facing applications."。文档把它和 MCP（agent 与工具、数据）、A2A（agent 与 agent）并列，AG-UI 负责 agent 与用户界面之间。
- 传输："AG-UI doesn't mandate how events are delivered, supporting various transport mechanisms including Server-Sent Events (SSE), webhooks, WebSockets, and more."。官方的 HttpAgent 用 POST 提交 RunAgentInput，返回事件流（SSE 或二进制）。
- 事件：生命周期（RUN_STARTED、RUN_FINISHED、RUN_ERROR、STEP_STARTED、STEP_FINISHED）、文本消息（START、CONTENT、END）、工具调用（START、ARGS、END、RESULT）、状态（STATE_SNAPSHOT、STATE_DELTA、MESSAGES_SNAPSHOT），以及推理、子 agent 等。STATE_DELTA 用 JSON Patch（RFC 6902）。
- 断线续传：没有定义专门的机制；MESSAGES_SNAPSHOT 的用途之一是 "synchronizing after connection interruptions"。
- 人工介入：run 以 interrupt 结束，客户端发起新的 run，在 RunAgentInput 的 resume 数组里回应每个未决的中断。

### 4.8 两类续传方式（归纳）

- **事件日志加游标**：服务器保存已经发出的事件，客户端带上最后收到的位置续传。MCP（SSE 的 Last-Event-ID）、LangSmith 的 thread 流（Last-Event-ID）、OpenAI 后台模式（sequence_number）、Letta 后台模式（seq_id）、Cloudflare AIChatAgent（SQLite 里的流式块缓冲）属于这一类。
- **快照加增量**：重连后先拿当前状态，再接收之后的变化，不重放错过的事件。pi-durable 的 watch、A2A 的 SubscribeToTask（第一条事件是当前状态）、AG-UI 的 STATE_SNAPSHOT 和 MESSAGES_SNAPSHOT、Letta 新版 SDK（重连后对账）属于这一类。

---

## 5. pi-durable 1.5.0 在传输上提供什么

- watch：`conversation.watch()` 先给当前值，之后每次提交给出新值和这次提交的 chord 增量操作。README 示例的注释是 "for example to a remote client that applies them"。回调执行期间到达的多次提交合并成一次；积压超过 10,000 个操作时改发整份视图。
- 窗口：watch 默认从最新 50 条开始，超过 100 条时一次去掉最旧的，留下最新 50 条；`from` 指定起点。"Each watch and observer has its own window."（规范）
- 重连："A client that joins late or reconnects starts from the current view; nothing is replayed."
- 客户端转录：`ConversationTranscript` 记住客户端已经看到的条目。每次收到视图都调用 `merge()`，它在顶部给出"加载更早"标记，在漏掉的地方给出缺口。重连时把 `transcript.resume` 作为新 watch 的窗口，只取漏掉的部分；放不进窗口时取最新的条目并留一个缺口，再用 `loadEarlier()`、`fillGap()` 按页补取，页由 `EntryLoader(query, limit, context)` 提供，例如调用 `conversation.entries()`。
- 客户端应用增量：chord 的 `applyImmutable(target, ops)`（`@earendil-works/chord/delta`）。
- 实时性：部分回答和工具输出默认最多每 100 ms 提交一次，watch 立刻看到；写入存储会延后，默认在 1,000 ms 内。进程崩溃最多丢失大约这段时间的输出。
- 唤醒：普通 Node.js 进程里，调度运行期间由定时器在到期时恢复睡眠的任务，并保持进程存活。会被驱逐的宿主（如 Cloudflare Durable Object）传入 `onWake`，由宿主自己设闹钟，闹钟触发时调用 `resume()`（README 有完整示例）。
- 网络层：pi-durable 不提供。v1.0–v1.1 的 coding-agent 曾在 experimental 下带有 server、protocol（CBOR 编解码）和 client 包，提交 7472cda0d（2026-10-12）把它们删除，提交说明没有写原因。

---

## 6. Cloudflare 的 PiHarness

Cloudflare Agents SDK 官方提供 `PiHarness`（从 `agents/harness/pi` 导入），在 Durable Object 里运行 pi-durable。

- 定位："PiHarness keeps your agent's work durable inside a Durable Object, even if it is interrupted mid-turn."。Agents 概览页的入门示例用的就是 PiHarness，模型用 Workers AI，"No API keys are required."
- 版本："The Pi packages are optional peer dependencies of agents, at ~1.6.1."；"Agents SDK 0.34.0 and later support Pi 1.6."。Pi 1.6 存的数据 Pi 1.5 读不了，在 Pi 1.6 上运行过之后回滚 Worker，会导致工具调用和模型请求被阻塞。"Pi Durable is experimental and its API can change in minor releases."
- 存储：Pi 的数据放在这个 Durable Object 的 SQLite 里，表名以 `pi_` 开头。会话就是 Pi 的 conversation，根会话的 id 为 "1"，可以创建、fork、列出。
- 客户端："PiHarness does not choose how clients reach a session. It gives you a watch of each session's state, and you send it over WebSockets, HTTP, or RPC."；"A watch lives in memory. After the object restarts, open a new watch."。示例应用用 WebSocket 把会话推给浏览器，浏览器用 `applyImmutable()` 应用增量。
- 唤醒："Pi's scheduler runs in memory, and an evicted object has none."。PiHarness 为对象安排一个由 Pi 的 `wake()` 驱动的 Lifecycle 任务；Pi 有工作时，心跳闹钟每 30 秒触发一次；停住的工具没有截止时间、也没有其他到期的工作时，对象可以休眠，直到 `harness.signal()` 送来信号。
- 恢复：对象被驱逐、崩溃或超出内存、CPU 限制后，下一次闹钟会重启对象，"Pi continues from its last checkpoint"。被打断的模型流保留部分回答，记一次失败并按 `settings.retry` 重试。标为 safe 的工具会重跑，其他工具不重跑，模型收到"被中断"的结果。连续被打断 `restartLimit` 次（默认 5）后以错误结束。
- 限制：单次模型请求流式输出超过 15 分钟可能被切断（闹钟调用最长 15 分钟，每 10 分钟交接一次）。页面写明 Pi Durable 目前还不能删除会话。

---

## 7. 渠道与审批

- dots："You can message or call dots in ChatGPT on desktop, web, and mobile."，也可以在 Slack 和 Teams 里发消息，短信即将推出。"Dots carry context across every channel, so your dot will have the full context wherever you reach it."（官方）
- dots 的权限：内置规则决定何时自主行动、何时请求批准；"Custom Rules let you allow specific actions, require approval, or block them."；会影响账户或分享信息的操作经过 auto-review；改密码等敏感任务始终由用户自己做；用户在 Activity View 查看进度（包括后台工作）并调整方向（官方）。
- Cloudflare Agents：同一个 agent 的消息广播给所有连接的客户端（见 4.5 节）。
- Letta：同一个 agent 可以 "across sessions, computers, and interfaces" 使用（见 2.5 节）。
- Super-agent：worker 没有向人提问的工具，提问经 Router 送给用户（见 2.1 节）。
- always-on 文章：需要确认的工具调用结束本次 run，问用户，收到答复后恢复（见 2.2 节）。
- A2A 用 INPUT_REQUIRED、AUTH_REQUIRED 状态表示等待用户；AG-UI 用以 interrupt 结束的 run 表示等待用户（见 2.6、4.7 节）。

---

## 8. 与 TGA 相关的待讨论问题

部署与拓扑：

1. Router 和 worker 放在同一个进程、同一个存储里（Super-agent 原型的做法，pi-durable 的持久子代理也是这种形态），还是每个 agent 一个独立的进程或存储（Cloudflare 每个 agent 一个 Durable Object，Claude Projects 每个 thread 一个云端会话）？pi-durable 一个存储同一时刻只能由一个进程持有，分开部署时 Router 和 worker 之间需要跨进程的通信协议。
2. 如果放在同一个存储里，worker 用 pi-durable 的持久子代理实现（示例 22，回答作为 follow-up 投回 Router），还是由宿主代码派发和汇报（Super-agent 原型的 Engine 加 Effects）？
3. 用户直接和某个 worker 对话时，worker 的回复直接显示给用户，还是也经过 Router？Super-agent 规定 worker 不直接与人交互；Claude Projects 允许用户进入 thread 直接指导。
4. 用户档案和记忆放在哪里，Router 和各个 worker 怎么共享？Claude Projects 的 thread 共享项目记忆；Letta 用共享的 Git 仓库。
5. 以后每个 worker 有自己的云电脑时，是只把执行环境分出去（pi-durable 的 `env` 按会话构建环境；Super-agent 2.5 节的计算与环境分离），还是把整个 worker 分出去？

忙碌时的新消息：

6. agent 忙碌时用户发来的消息，默认按 follow-up 排队，还是 steer 并入当前 run？要不要让用户选？是否需要 LangSmith 那样的 interrupt 或 rollback？

传输：

7. 客户端协议直接采用 pi-durable 的 watch（视图加 chord 增量，再加 ConversationTranscript 续传），还是另做一层事件日志加游标（MCP、LangSmith、OpenAI、Letta 的做法），或者对外兼容某个标准协议（AG-UI、A2A）？
8. 连接方式用 WebSocket（Cloudflare Agents、PiHarness 示例），还是 HTTP POST 加 SSE（MCP、A2A、OpenAI）？
9. 每个渠道的"当前对话"由客户端自己记，还是服务端按渠道或设备记？
10. CLI 连接云端用什么凭据认证？
11. 斜杠命令（/model、/new、/list、/switch）和普通消息走同一个通道，还是用单独的接口？

部署形态：

12. 云端是普通服务器上常驻的 Node.js 进程（定时器唤醒，SQLite 文件），还是 Cloudflare Durable Object 加 PiHarness？后者目前要求 Pi 1.6，开发者在学的是 1.5.0，两个版本的存储不兼容。服务器放在国内还是海外（另行讨论）也会影响这一项。
13. 阶段 A 在本地运行时，前后端之间是否就采用上云后的同一套协议？

---

## 9. 出处

本地资料：

- [super-agent.md](./super-agent.md)、[claude-projects-always-on.md](./claude-projects-always-on.md)、[pi-durable.md](./pi-durable.md)
- pi-durable 1.5.0：`pi/packages/durable/README.md`、`docs/spec.md`、`src/harness/types.ts`、`test/examples/22-subagent-background.ts`、`test/examples/28-sandbox-per-conversation.ts`；chord 1.5.0：`pi/packages/chord/src/delta/index.ts`

产品与框架：

- OpenAI dots：https://openai.com/index/introducing-dots/
- TechCrunch（2026-10-26）：https://techcrunch.com/2026/10/26/how-openai-turned-its-coding-tools-into-dots-an-always-on-personal-assistant/
- SiliconANGLE（2026-09-29）：https://siliconangle.com/2026/09/29/openai-launches-dots-always-on-ai-agents-in-chatgpt-with-their-own-cloud-computers/
- Cloudflare Agents 概览：https://developers.cloudflare.com/agents/
- Cloudflare Agents 聊天 agent：https://developers.cloudflare.com/agents/communication-channels/chat/chat-agents/
- Cloudflare 续流更新日志：https://developers.cloudflare.com/changelog/post/2025-11-26-agents-resumable-streaming/
- Cloudflare PiHarness：https://developers.cloudflare.com/agents/harnesses/pi/
- LangSmith double texting：https://docs.langchain.com/langsmith/double-texting
- LangSmith 流式：https://docs.langchain.com/langsmith/streaming
- LangSmith 后台 run：https://docs.langchain.com/langsmith/background-run
- Letta 长时间运行（旧版 V1 SDK）：https://docs.letta.com/guides/agents/long-running
- Letta 有状态 agent：https://docs.letta.com/concepts/stateful-agents
- Letta 共享记忆：https://docs.letta.com/concepts/shared-memory
- Letta Agent SDK 会话：https://docs.letta.com/agent-sdk/sessions
- OpenAI 后台模式：https://developers.openai.com/api/docs/guides/background

协议：

- MCP 传输（2025-11-25）：https://modelcontextprotocol.io/specification/2025-11-25/basic/transports
- A2A 规范（v1.0.0）：https://a2a-protocol.org/latest/specification/
- AG-UI：https://docs.ag-ui.com/introduction 、https://docs.ag-ui.com/concepts/architecture 、https://docs.ag-ui.com/concepts/events
