# Claude Projects 改版与 Always-on Agent 调研

调研目的：开发者打算外围参考 Router/Worker 架构、内核用 pi-durable 构建 TGA。Claude 在 2026 年下半年发布的两篇文章分别讨论了"由一个对话协调多个会话"和"常驻 agent 怎么搭"。本文整理这两篇，并与 [super-agent.md](./super-agent.md)、[pi-durable.md](./pi-durable.md) 对照。本文只记录事实，不包含 TGA 的设计决定；涉及 TGA 的内容集中在第 5 节，只列问题。

范围：

- 《Projects redesigned: from folder to conversation》，Claude 官方博客，2026-09-17，未署名作者。
- 《Building always-on agents》，Claude 官方资源文章，作者 William Hu，2026-11-13。

方法：两篇都读了原文全文。引用的原文只取短句，其余为转述。调研时间 2026-12-03。

> 状态：初稿，待开发者审阅。

---

## 1. 两篇文章的关系

- **Projects 改版**是 Claude Code 的一项产品功能：用户面对一个协调者，由它把工作分给多个并行的会话；用户离开电脑后，工作还会继续。它解决的是"一个人同时盯不过来多个会话"。
- **《Building always-on agents》**是写给开发者的最佳实践文章，讲的是**一个常驻 agent 本身**怎么搭：什么时候醒来、两次运行之间保留什么、结果怎么送到用户手里。文章没有描述协调者或路由层。
- 两篇的共同点：状态都放在模型的上下文窗口之外，用户只面对一个入口。

---

## 2. Projects 改版

副标题是"A new experience for Claude projects, now available in beta in Claude Code"。正文分为开头、"Threads do the work, Claude directs it"、"Context builds over time"、"What's next"四部分。

### 2.1 要解决的问题

- 标题是"from folder to conversation"：项目从"一个放文件的文件夹"变成"一段对话"。
- 原文开头："Managing multiple sessions across a build used to require you to divide the work, juggle handoffs, and stitch the results back together."（以前在一个构建任务中管理多个会话，需要你自己拆分工作、来回交接、再把结果拼起来。）
- 改版后，用户只描述要做成什么，由 Claude 管理工作：拆分需求的范围、分派工作、协调并行的 thread、审查产出、汇总成最终结果。
- 用户可以全程引导进度，"even from your phone"（在手机上也行）；用户离开电脑后，工作还会继续。
- 原文举了两个例子：
  - 给项目设定目标"降低结账接口的 p75 延迟"，让 Claude 在并行的 thread 里分析每个接口的性能、测试优化方案、提交 PR。
  - 连接 API、网页端和移动端三个仓库，设定目标"下线一个废弃的 v1 接口"。Claude 为每个仓库建一个 thread，迁移调用方、跑测试、提交 PR，最后告诉用户哪些 PR 要先合并。

### 2.2 结构

```
 开发者 ── 主项目对话 ──▶ 协调者（coordinator）
    │                    │ 拆分范围、分派、协调、审查、汇总；主动检查进度并跟进
    │                    │ 交给新开的 thread，或已有的 thread
    │     ┌──────────────┼──────────────┐
    └──▶ thread A     thread B       thread C   （每个是一个 Claude Code 云端会话，
  也可以直接进入        │                         有自己的分支和仓库副本）
  某个 thread 指导     └── 内部还可以再用子 agent、循环、工作流拆分
          └──────────────┴──────┬───────┘
                     共享项目记忆 + 项目资料库
```

- **建立项目**：选定一个目标和仓库（或其他上下文）后，Claude 先建议可以马上着手的工作。可以配置云端环境、连接器、插件、指令和模型。
- **和协调者交流**："You can monitor and guide progress in the main project chat, or dive into each individual thread to examine and steer the details."（可以在主项目对话里查看和引导进度，也可以进入单个 thread 查看和调整细节。）原文的说法是："Brief Claude in the project the way you'd brief a chief of staff and it routes work to new or pre-existing threads."（像给幕僚长交代工作那样交代给项目里的 Claude，它会把工作分给新的或已有的 thread。）
- **跟进**："Claude also checks in and follows through on work."（Claude 会主动检查进度并跟进到底。）连接了仓库时，thread 会提交 PR、跑测试；处理文档时，会阅读并起草。
- **thread**："Under the hood, each thread is a Claude Code cloud session working on its own branch and copy of the repo."（在底层，每个 thread 是一个 Claude Code 云端会话，在自己的分支和仓库副本上工作。）
- **thread 内部还可以拆分**：每个 thread 需要时可以再用子 agent、循环和工作流，把分到的工作拆成几块，让大任务完成得更快。
- **冲突**：协调者负责让工作保持有序；如果几个 thread 改了同一处代码，就像普通 PR 一样按合并冲突解决。
- **运行位置**：thread 目前在云端运行；在用户自己的机器上、和本地工具与代码一起运行，以及在内网环境中运行，"coming very soon"。

### 2.3 记忆与资料库

- "Over time, Claude learns more about the project details and applies them to its work. Every thread now adds to and draws from a shared memory, reducing the need for complex prompt engineering."（Claude 会逐渐了解项目的细节并用到工作中。每个 thread 都往共享记忆里写、从里面读，减少了复杂提示词工程的需要。）
- 原文举的记忆例子：发布改到了周五、某个导出功能为什么被砍掉、改动计费服务之前要先找谁确认。
- Claude 还会记住用户的工作方式和沟通风格。用户可以调整它检查进度的频率、开新 thread 的频率，以及每次更新写得多详细。
- **资料库**：收集用户添加的文件和 Claude 生成的产出物，帮助找到相关材料，让新的工作建立在过去的成果之上。
- 原文有一张动图，说明文字是："One project across a week. Each request opens a thread on the right; the memory, the decisions, and the results build underneath."（一个项目的一周。每个请求在右侧开一个 thread；记忆、决定和结果在下方逐渐积累。）

### 2.4 用量与设置

- "Projects can run several threads at once, and each one is a full Claude Code session. Because of this, projects can reach usage limits faster."（一个项目可以同时运行几个 thread，每个都是完整的 Claude Code 会话，所以会更快达到用量上限。）
- 可以查看单个项目的用量，并分别为协调者对话和执行任务的 thread 选择模型与推理强度。原文没有给出默认值。

### 2.5 开放范围

- 2026-09-17 起，向部分使用 Claude Code 云端会话、且在网页端和桌面端没有已有项目的 Pro、Max 用户开放测试版，随后一周扩大到更多用户；之后再扩展到 Claude 的所有产品以及 Team、Enterprise 计划。
- 已有的 Pro、Max 项目照旧可用，随着推广扩展到对话和 Cowork 时再升级。
- 页面的相关文章列表里有一篇 2026-11-30 的《Claude projects are now in beta on Team and Enterprise plans》，本文没有读。

### 2.6 原文没有说明的内容

- 协调者是不是一段一直延续的对话，对话变长之后怎么处理。
- thread 怎么向协调者汇报，协调者怎么审查和汇总。原文只在例子里说协调者会告诉用户结果，例如哪些 PR 要先合并。
- thread 之间是否直接通信。
- 怎么通知用户、什么时候向用户要输入。原文只说 Claude 会"check in"（主动检查进度并汇报），可以在手机上引导。
- thread 怎么结束。
- 共享记忆由谁在什么时候写入、怎么组织、保存多久。

---

## 3. Building always-on agents

### 3.1 定义

- always-on agent 是有状态、会主动行动的 agent，能跨会话管理上下文，在没有人直接监督的情况下行动。它和其他 agent 跑的是同一个核心循环，区别在外围架构：什么时候醒来、两次运行之间保留什么、结果怎么送到用户手里。
- "An always-on agent is not actually 'always on.' This is just a description of the user experience."（常驻 agent 并不真的一直开着，这只是对用户体验的描述。）agent 大部分时间在睡觉。
- **run**：醒来一次叫一个 run。事件到达后，agent 在一个 **session**（它的消息和工具调用记录）里工作，保存状态后睡回去。

### 3.2 五个基本组件

| 组件 | 内容 |
|---|---|
| 事件收件箱 | webhook、定时、后台任务、用户消息等来源都写入一张持久的表，不直接调用 agent，这样可以避免多个 run 互相竞争和丢事件。由三部分组成：持久列表（通常是数据库表）、接收方（通常是 HTTP 端点）、worker。事件按来源 id 去重，并记录处理状态。建议从每个用户一个收件箱开始 |
| 定时器 | 分两种：agent 自己设定的跟进（截止时间）和周期任务。定时器单独存放，"A timer doesn't initiate a run on its own"：调度器轮询到期的定时器，标记跟进完成或推进周期，再往收件箱里加一个事件 |
| 记忆 | 单独存放，通常是由数据库或对象存储支撑的文件，比 worker 活得久。只存在别处查不到的东西，其余存指针。建议的类型：用户指令（每次 run 都加载）、用户笔记（加载索引，细节文件按需读）、历史消息（避免说重复的话）、任务进度文件。可选的 "dreaming"：回顾过去的 session，整理记忆 |
| 权限 | 文章称这是 always-on agent 风险最大的地方。组成：凭据存储（由 agent 之外的代理给出站请求加上凭据）、带分类器把关高风险操作的自动模式、延迟执行的工具调用。延迟执行时，本次 run 结束并保存 session，问题发给用户；用户的回答作为一个收件箱事件回来，恢复 session。等待期间 worker 可以处理其他事件 |
| 发件箱 | 后台工作意味着用户收到的是结果，不是一步步的过程。一次 run 结束时有三种可能：发一条消息、保持安静、延迟一个调用。多数 agent 用一个简单的"发送"工具就够了；需要控制发消息的节奏或做错误恢复时，才需要正式的发件箱（一张表加一个分发器） |

### 3.3 唤醒、并发与排队

- 接收方快速确认事件并写入收件箱，然后唤醒 worker。worker 从收件箱取待处理事件；收件箱是事实来源，worker 崩溃后，新的 worker 可以重试。
- "An inbox should only have one active worker at a time."（一个收件箱同一时刻只能有一个活跃的 worker。）
- run 进行中到达的新事件有三种处理方式：排到下一次 run、并入当前 run、中断并重新开始。短时间内连续到达的消息合并成一次 run。
- 接续之前工作的事件恢复原来的 session，其他事件开新的 session。
- 需要更多并行时，再拆分收件箱。

### 3.4 状态与持久化

- 记忆是 worker 之外的持久存储；session 跨 run 保存对话记录。
- 系统提示、工具、记忆这些上下文开销每次 run 都要付，所以要精简，并利用提示缓存。
- 长 session 会被压缩或替换，必须长期保留的东西要写进记忆。

### 3.5 自建与托管

- **自建**（基于 Messages API 或 Agent SDK）：收件箱、worker、定时器和调度器、记忆存储、凭据代理、发件箱或发送工具，都由开发者实现；agent 循环、session 和工具（记忆工具、自动模式、延迟调用）由平台提供。
- **托管**（Claude Managed Agents，测试版）：平台托管周期日程、记忆、权限、session 和 run。harness、沙箱和 session 日志相互分离，harness 出错后可以从最后一个事件恢复。周期日程直接启动 session，不经过收件箱。跟进定时器、收件箱和发件箱仍由开发者实现。

### 3.6 建议与常见问题

- 接收方要快，深入的校验（例如提示词注入检查）放到 run 里做。
- 收件箱是事实来源；一个收件箱只配一个 worker；连续事件合并处理；定时器不要放进收件箱。
- 记忆保持精简，多存指针；外部内容放进只读的记忆存储。
- 凭据通过代理注入，不进入 agent。
- "In practice, it's better for the agent to start quiet and then earn more of the user's attention over time."（实践中，agent 最好先安静，再慢慢赢得用户更多的注意力。）发消息太多和该说话时沉默都是问题，建议用评测来调整发消息的频率。

---

## 4. 与 Super-agent、pi-durable 的对照

### 4.1 协调层：Projects 与 Super-agent 的 Router 层

Super-agent 一侧的内容见 [super-agent.md](./super-agent.md) 2.2、2.3 节。

| 方面 | Projects 改版 | Super-agent |
|---|---|---|
| 用户入口 | 主项目对话，面对协调者 | 用户始终面对同一个 Super-agent，Router 层处理所有人类交互 |
| 协调者做什么 | 拆分范围、分派、协调、审查、汇总，主动检查进度并跟进 | 只做人类交互和任务分派，不执行具体任务，可以不配 Bash；不介入单个任务的拆分 |
| 执行单元 | thread，每个是一个 Claude Code 云端会话，有自己的分支和仓库副本；内部可以再用子 agent、循环、工作流拆分 | Worker，上下文互相隔离，配完整的执行工具；内部可以创建子 agent，或者本身就是一个 Agent Team |
| 用户能否直接接触执行单元 | 能：用户可以进入单个 thread 查看和调整细节 | 不能：Worker 不直接与人交互，向 Router 报告，由 Router 统一回复用户 |
| 分派目标 | 新开的或已有的 thread | Router 根据 Thread 的首个事件创建 Worker；后续事件按订阅直接送给 Worker，不再经过 Router |
| 记忆 | 所有 thread 读写的共享项目记忆，包括项目细节和用户的工作与沟通风格；另有项目资料库 | Router 层是全局的顺序点、协调点和记忆；用链式召回按引用找回旧任务 |
| 冲突 | 同一处代码按合并冲突处理 | 订阅了同一 Thread 的 Worker 收到同样的事件，自行发现和解决冲突；少量跨任务协作由 Router 居中协调 |
| 模型配置 | 协调者对话和 thread 可分别选模型和推理强度 | Router 用较轻的模型；Worker 通常用最强的模型 |
| 用户可调的行为 | 检查进度的频率、开新 thread 的频率、更新的详细程度 | 语义层策略用提示词编写，可以随时开关或新增 |

两者的骨架相同：一个前台协调者，加上多个上下文隔离的执行会话。差别主要在三处：
- **用户能否直接进入执行会话**：Projects 可以，Super-agent 不行；
- **记忆放在哪里**：Projects 是所有 thread 共享的记忆，Super-agent 是 Router 层；
- **后续事件怎么路由**：Super-agent 有订阅直通的快路径，Projects 的原文没有提到类似机制。

### 4.2 常驻运行：Always-on 的组件与 pi-durable 1.5.0

pi-durable 一侧的内容见 [pi-durable.md](./pi-durable.md) 对应各节；"有无"以 1.5.0 的公开 API 为准。

| Always-on 的做法 | pi-durable 1.5.0 中的对应 |
|---|---|
| 事件先写进持久收件箱，按来源 id 去重 | `submit` 的每次提交都写入存储；`requestId` 用于去重；排队中的提交在 `pi.inbox` 文档里（4.1 节） |
| run 进行中来了新事件：排到下次、并入当前、中断重来 | `whenBusy` 的 `followUp`（排到本次回答之后）、`steer`（并入当前 run）、`reject`；中断用 `abort()`（4.1 节） |
| 一个收件箱只有一个 worker | 一个会话同一时刻只有一个 run；一个存储同一时刻只能由一个进程打开（7.1 节） |
| 定时器单独存放，到期后由调度器往收件箱加事件 | 睡眠任务 `sleepUntil`，到时间后从检查点继续，可以在醒来时向会话提交消息；没有 cron，周期工作写成循环任务（第 8 节） |
| 接续的事件恢复原 session，其他事件开新 session | 多个会话；会话可以由任务拥有（3.4 节） |
| 记忆是独立的持久存储 | 没有内置的记忆功能；会话作用域的文档可以保存应用状态，记忆的提取、存储、检索由宿主实现（第 11 节） |
| 延迟执行的工具调用：结束 run，问用户，回答作为新事件回来后恢复 session | `beforeTool` 可以阻止调用（返回 `block` 文本）或改写参数；工具结果可以设 `control.terminate` 结束本次 run（`src/harness/types.ts` 的 `ToolControl`）。没有找到"挂起这一次调用、用户批准后恢复同一次调用"的内置机制 |
| 凭据代理 | 没有；用户与权限由宿主实现（第 11 节） |
| 发件箱或发送工具 | 没有；`conversation.watch()` 提供会话的结构化视图和增量，渠道由宿主实现（第 9、11 节） |
| 托管版中 harness、沙箱、session 日志相互分离 | 执行环境是 `ExecutionEnv` 接口，可以换成沙箱或远程实现（6.4 节）；条目只追加，崩溃后从最近的提交继续（第 7 节） |

---

## 5. 与 TGA 相关的待讨论问题

以下只是问题和相关事实，不是结论。

1. **收件箱**：pi-durable 的 `submit` 已经持久化并支持去重。TGA 的外部事件（定时、webhook、渠道消息）是直接 `submit`，还是像文章建议的那样先写进一张独立的收件箱表，再由 worker 统一处理？
2. **单一会话与收件箱的数量**：文章建议从每个用户一个收件箱、一个 worker 开始，需要更多并行时再拆分；Projects 和 Super-agent 则用协调者加多个执行会话。TGA 的 MVP 只做 worker，那么 worker 内部用一个会话还是多个会话？以后加 Router 层时，worker 的收件箱如何对接？
3. **定时器**：用睡眠任务实现，还是按文章的做法，独立存放定时器，由调度器往收件箱加事件？两种做法在补发错过的时点、去重上有什么差别？
4. **记忆**：文章的四类记忆和 dreaming、Projects 的共享项目记忆、Super-agent 的 Router 层记忆和链式召回，分别对应不同的组织方式。TGA 的"任何会话的记忆溯源"按哪种方式组织？
5. **权限与确认**：文章的"延迟调用，问用户，作为新事件恢复"在 pi-durable 1.5.0 中没有现成机制。`beforeTool` 加 `control.terminate` 的组合是否够用，还是需要另外实现？
6. **主动性**："start quiet and earn attention"和"多层主动提醒"如何平衡？用什么评测来调整发消息的频率？Projects 让用户自己调节检查进度的频率和更新的详细程度，TGA 是否也这样做？
7. **协调层的形态**：以后做 Router 层时，Projects 的协调者（路由到新的或已有的 thread、共享记忆）和 Super-agent 的 Router（单个常驻会话、Thread 订阅直通）各有取舍，TGA 倾向哪一种？
8. **用户能否看到执行会话**：Projects 允许用户进入单个 thread 查看和调整，Super-agent 的 Worker 不直接与人交互。在"单一会话"的产品原则下，TGA 的用户能否看到或进入某个 worker 的工作过程？
9. **成本**：Projects 的每个 thread 都是完整会话，额度消耗更快；Claude 2026-01 的文章说多 agent 系统通常消耗单 agent 的 3–10 倍 token（见第 6 节）。TGA 在什么条件下值得开多个执行会话？

---

## 6. 相关文章

以下只读了摘要或第三方总结，没有细读原文：

- 《Building effective agents》（Anthropic，2024-12）：总结了常见的 agent 模式，其中 Routing 先对输入分类、再交给专门的流程，Orchestrator-workers 由中心 LLM 动态拆分任务、分给 worker。
- 《How we built our multi-agent research system》（Anthropic，2025-06）：主 agent 协调、并行子 agent 执行的研究系统；以 Claude Opus 4 为主、Claude Sonnet 4 为子 agent，在内部研究评测中比单 agent 的 Claude Opus 4 高 90.2%。
- 《Building multi-agent systems: When and how to use them》（Claude，2026-01-23）：讨论什么时候值得用多 agent；多 agent 系统通常消耗单 agent 的 3–10 倍 token。
- 《Scaling Managed Agents: Decoupling the brain from the hands》（Anthropic，2026-04-08）：据第三方总结，把 agent 拆成"大脑"（模型和 harness）、"手"（沙箱和工具）和 session（放在上下文窗口之外、只追加的事件日志），由 harness 决定把什么取进上下文。只读到官方页面的摘要。

---

## 7. 来源

- [Projects redesigned: from folder to conversation](https://claude.com/blog/projects-redesigned)（Claude 博客，已读原文）
- [Building always-on agents](https://claude.com/resources/articles/building-always-on-agents)（Claude，已读原文）
- [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents)（Anthropic）
- [How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system)（Anthropic）
- [Building multi-agent systems: When and how to use them](https://claude.com/blog/building-multi-agent-systems-when-and-how-to-use-them)（Claude）
- [Scaling Managed Agents](https://anthropic.com/engineering/managed-agents)（Anthropic，只取得摘要）
