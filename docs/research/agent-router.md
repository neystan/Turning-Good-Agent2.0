# Router 层调研：协调者怎么派活、结果怎么到用户、怎么知道全局

调研目的：开始阶段 C（Router 层）之前，了解成熟产品里"一个协调者加多个执行会话"具体怎么做。已有的三份调研（[super-agent.md](./super-agent.md)、[cloud-architecture.md](./cloud-architecture.md)、[claude-projects-always-on.md](./claude-projects-always-on.md)）写在阶段 A 之前，讲的是骨架；这次补八个具体问题：执行会话的结果怎么到用户，用户直接进执行会话说的话协调者怎么知道，协调者记什么、上下文怎么控制，派给已有的执行会话还是新建，协调者用什么工具和模型，定时任务和外部事件先进哪，出错和超时怎么处理，多花多少钱。同时在本地核实 pi-durable 1.5.0 和 TGA 现有代码里现成的能力。本文只记录事实，不包含 TGA 的设计决定；涉及 TGA 的内容集中在第 7 节，只列问题。

范围：

- Anthropic 一系：Claude Projects 的协调者、《Building always-on agents》、Claude Code 的 agent teams、子 agent、后台会话和跨会话消息、Claude Managed Agents 的多 agent 和会话线程、三篇讲多 agent 的文章（第 2 节）。
- 面向消费者的常驻个人 agent：OpenAI dots、Manus、Grok Bot，另补 Gemini Tasks、Perplexity Computer、Meta Muse（第 3 节）。
- 开源的 agent 和框架：OpenClaw、Hermes Agent、Letta、Agent Zero、LangGraph 的 supervisor 和 swarm（第 4 节）。
- DeepSeek Super-agent 原型仓库的补读：提示词、工具、汇报格式、领域模型、生命周期（第 5 节）。
- 本地核实：pi-durable 1.5.0 里每个对话单独的配置、送消息的几种方式、回答完以后的钩子；TGA 已有的送信部件、列出对话等（第 6 节）。

方法：4 个子智能体（Sonnet 5.5）分头读官方文档、帮助中心、官方仓库（固定到提交）和文章原文；官方没说的才用二手资料，标"二手"；根据间接证据得出的标"推断"；经摘要工具转述、不是页面原话的标"转述"。官方文档大多不标日期，没写日期的都是 2026-12-14 读到的版本。网页经抓取工具读取，个别引语可能和原文有字词出入。Claude Managed Agents 的两页英文版打不开，读的是同一页的德文版，那一小节没有英文原话。我用搜索复核了两句引文（2.1 的"It sees what threads report back…"和 3.2 的"No task can read another task's chat…"），都在官方页面上；Super-agent 原型里和分派有关的四份文件（`prompts/dispatch.md`、`prompts/subscriptions.md`、`src/app/cards.ts`、`src/app/assessment.ts`）我按提交另读了一遍，5.1 和 5.5 里出自它们的引文对得上。其余引文没有逐条复核。第 6 节是我读本地的类型定义、README 和 TGA 源码得到的，没有另外跑实验。调研时间 2026-12-14。

已有调研里下面几处说法要更正或补充（原文没改）：

- super-agent.md 第 8 行：原型仓库的提交 `8c32a9d` 写的是 2026-11-03；GitHub 接口给的作者时间是 2026-10-31（子智能体读到的，没有复核）。同一行"没有读源码和 `prompts/` 下的提示词"，这次读了（第 5 节）。
- claude-projects-always-on.md 4.1 节的表和 cloud-architecture.md 第 8 节第 3 问写"Super-agent 的 Worker 不直接与人交互"：这是文章的说法；原型里人可以直接在执行会话里写，worker 也有自己确认请求的工具（5.2、5.8）。
- claude-projects-always-on.md 只读了 2026-09-17 的博客；Claude Projects 现在有官方文档页，细节以它为准（2.1）。
- super-agent.md 2.6 节的 Watchdog（评估 worker 有没有实质进展）：原型没有做，只有对服务是否存活的每小时检查（5.7）。

> 状态：初稿，待开发者审阅。

---

## 1. 速览

按阶段 C 开始前要定的问题排列。括号里是详细内容所在的小节。

1. **执行会话的结果怎么到用户**：
   - 协调者重写、不转原文的：Claude Projects（"It sees what threads report back, not every step they take."，完整结果留在执行会话里）（2.1）；Super-agent 原型（提示词要求重写成一句，"must not forward the report or compress it point by point"，IM 里 100 词是硬上限）（5.1）；dots（后台任务向 dot 汇报，再由 dot 决定带什么给用户，转述）（3.1）。
   - 只交回最后的回答或摘要的：Claude Code 的子 agent 和 agent teams、Managed Agents、Hermes、Letta、OpenClaw、LangGraph（默认 `last_message`）（2.3 至 2.5，4.1 至 4.5）。
   - 什么时候才告诉用户：Super-agent 原型只在 worker 报"做完了"或有要人决定的问题时才回复，"Default to silence while working."（5.1）；Claude Projects、dots 让用户用自然语言定汇报的频率（2.1、3.1）；Grok Bot 的主 Bot 没事时保持安静（3.3）；OpenClaw 的父方可以回 `NO_REPLY` 不告诉用户（4.1）。
   - 结果以什么身份进协调者的上下文：
     - 标明"不是用户说的"的自动消息：Claude Code 的完成通知，Hermes 以 `[ASYNC DELEGATION COMPLETE — <id>]` 开头的新消息，Letta 的 `task_notification`，OpenClaw 的"内部完成事件"（2.4、4.1 至 4.3）。
     - 工具结果：Agent Zero（同步调用）、LangGraph（4.4、4.5）。
     - 插进协调者当前这一轮的 JSON 消息，靠 `kind` 字段区分：Super-agent 原型（5.3）。
     - Claude Projects、dots、Manus、Grok Bot 没查到。
2. **用户直接进执行会话说的话，协调者怎么知道**：
   - 用户能直接进执行会话说话的：Claude Projects、agent teams、dots、Manus、Grok Bot、Super-agent 原型、Agent Zero、OpenClaw 设成可见的会话（2.1、2.3、3.1 至 3.3、4.1、4.4、5.8）。不能的：Hermes（只能排队插话或在任务上评论）、OpenClaw 默认的隐藏子 agent（只读）（4.1、4.2）。
   - 协调者怎么知道，只有两家写了：Manus 是协调者按需去读（"No task can read another task's chat unless the main task reads it for you."）（3.2）；Super-agent 原型里，人在原来的线程里追问时，消息直通 worker，Router 只收到一条 `follow_up` 通知（5.1、5.8）。其余都没查到，包括人直接在 Super-agent 的执行会话里写的情况。
3. **协调者记什么，上下文怎么控制**：
   - 没有常驻名单、按需查的：Super-agent 原型每来一条新消息附上最多 8 个相关工单的摘要卡，其余用一个读取工具按编号查（5.5）；OpenClaw、Hermes 给模型列出的工具，不每轮注入，OpenClaw 的系统提示还要求不要循环轮询（4.1、4.2）。
   - 靠近期内容加记忆的：Claude Projects 的协调者"works from recent messages, recent threads, and project memory rather than its full history"，记忆是文件（`MEMORY.md` 索引加其他文件）（2.1）；dots、Grok Bot 各有自己的笔记，不是完整的对话记录（3.1、3.3）。
   - 协调者只有一个常驻会话、靠压缩的：Super-agent 原型（没有轮换或重开）、Hermes 的网关会话、OpenClaw（默认不自动重置）（4.1、4.2、5.9）。
4. **派给已有的执行会话还是新建**：
   - 由模型定、用户能用自然语言改规则的：Claude Projects（"instructions Claude keeps to, not enforced settings"）、agent teams、Grok Bot（2.1、2.3、3.3）。
   - 默认新建、明确指向才并到已有的：Super-agent 原型（"A message on a similar subject is a new request"；"A duplicate ticket can be closed; a wrong attachment subscribes the ticket to the whole thread and stays."）（5.1）。
   - 默认不拆、用户明说才另开的：Manus（3.2）。
   - 复用的代价：Claude Projects 文档写空闲的执行会话收到追问时要重读整段对话，新开的可能更省（2.1）。
   - 同时几个：Super-agent 原型默认 3 个、最多 16 个；Managed Agents 一个会话最多 25 个子线程；Gemini Tasks 最多 15 个；OpenClaw 8 个同时执行；Hermes 10 个；agent teams 建议 3 到 5 个、没有硬上限（2.3、2.5、3.4、4.1、4.2、5.6）。
5. **协调者的工具和模型**：
   - 协调者只分派、不执行的：Super-agent 原型的 Router 不能写文件、不带子代理，"不读代码"是提示词规则而不是工具限制（5.1、5.2）；Hermes 的看板文档写"A well-behaved orchestrator does not do the work itself"（4.2）。
   - 协调者自己也能执行的：agent teams 的 lead（文档提到它会自己动手而不等成员）、dots、Grok Bot 的主 Bot、Manus 的主任务、OpenClaw 的主 agent（2.3、3.1 至 3.3、4.1）。
   - 模型能分开配的：Claude Projects（协调者和执行会话各一项）、Super-agent 原型、OpenClaw、Hermes、Letta、Agent Zero（2.1、4.1 至 4.4、5.11）。轻重相反的两种建议：Super-agent 的文章说 Router 用较轻的模型；Hermes 推荐编排者用前沿模型、worker 用便宜的（4.2、5.11）。
6. **定时任务和外部事件先进哪**：
   - 直接进执行会话、不经过协调者的：Claude Projects（定时任务"runs as threads in that project"，推断）、Super-agent 原型（已订阅线程的后续事件由程序直通 worker，没人订阅的才进 Router）、Agent Zero、Manus（可选接着同一个任务或每次新开）（2.1、3.2、4.4、5.10）。
   - 在所属的那个 agent 自己的对话里跑：Grok Bot 的例行任务属于某个 Bot（3.3）。
   - 每次新建会话的：Hermes、Letta 的 `letta cron`、OpenClaw 的 isolated（4.1 至 4.3）。
7. **出错、超时、卡住**：
   - 出错作为状态送回协调者，由它决定：agent teams、Claude Code 子 agent、OpenClaw、Hermes、Letta（2.3、2.4、4.1 至 4.3）。
   - 停下来等人：Super-agent 原型报 blocked 或 failed 后不再自动输入；Claude Projects 失败的执行会话进"Waiting on you"分组（2.1、5.7）。
   - 检查有没有卡住的只有 Hermes（轮间 450 秒、工具内 1200 秒无进展就中断；看板心跳超过 4 小时回收）（4.2）。Claude Projects、agent teams、Super-agent 原型都没有查到对进展的自动检查（2.1、2.3、5.7）。
8. **费用**：Anthropic 的文章说多 agent 系统"typically use 3-10x more tokens"；Claude Projects 文档写协调者读汇报、做决定本身要花 token，用量上限来得更快；Super-agent 的实验里去掉直通后缓存读取 token 多约 37%；LangChain 的对比表说重复请求时有状态的模式省 40% 到 50% 的调用（2.1、2.6、4.5、5.11）。

---

## 2. Anthropic 一系

### 2.1 Claude Projects 的协调者

出处是官方文档页《Let Claude coordinate ongoing work with Projects》（公开测试版）。

- **结果怎么到用户**：
  - 协调者"sees what threads report back, not every step they take."；"A thread's full results stay in the thread, so open the thread to read them."
  - 用户可以用自然语言调汇报方式，例如"Only post when something finishes or is blocked"、"Give me a status update on every thread"。
  - 桌面端默认在三种情况弹通知：协调者在对话里发言、thread 报错、thread 需要用户输入；可以另加"每个 thread 完成一轮就通知"。
  - 结果以什么身份进协调者的上下文、有没有"这条不用回复"的机制，没查到。
- **用户直接进 thread**：可以。"A message there goes straight to that thread, while a follow-up in the project conversation reaches it only when Claude matches the follow-up to that thread."用户还能在 thread 里回答权限提示、按 Stop 打断；在项目对话里说"继续"，不会让一个等待批准的 thread 继续。用户在 thread 里说的话协调者怎么知道，没查到。
- **协调者记什么**：
  - 协调者是"one long-running session"，"keeps track of every thread it started"。台账有哪些字段、存在哪，没查到。
  - 界面（不是协调者的上下文）按状态给 thread 分组：Ready for review、Waiting on you、Working、Landing、Idle、Resolved。Resolved 有三种来源：用户手动标，Claude 在用户做完最后一步后标，一周无活动自动标。
  - 上下文："the conversation works from recent messages, recent threads, and project memory rather than its full history."；"Threads compact automatically"。协调者换新会话的机制没查到。
  - 项目记忆是文件：`MEMORY.md` 索引加其他文件，每个云端 thread 启动时读索引，需要时再开其他文件。项目指令上限 16,000 字符。Claude 会把"最多同时跑 N 个"之类的偏好自己存进记忆。
- **派给谁**：
  - 由模型定："Claude starts a thread for each piece of work or passes it to the thread already working in that area, and answers quick questions in place."它会告诉用户派给了哪个 thread。
  - 用户可以改规则，例如"Reuse an existing thread for follow-ups in the same area"、"Run at most two threads at a time"；这些是"instructions Claude keeps to, not enforced settings"。
  - 复用的代价："The idle thread re-reads its whole conversation when a follow-up reaches it, so a fresh thread can use less."
  - 一个 thread 只属于一个项目。同时最多几个，没查到。
- **工具和模型**：Project settings 里"Coordinator"和"Threads"各选模型，thread 还能另设推理强度。协调者有没有执行类工具、提示词原文，没查到。
- **定时任务**：在项目里要求定时工作时，Claude 建一个云端定时任务，"runs as threads in that project"；一次运行可以接着某个已有的 thread。据此定时任务不经过协调者（推断，文档没明说）。暂停项目会拦住定时任务。外部事件怎么进项目，没查到。
- **出错和卡住**：
  - thread 报错触发桌面通知，失败的 thread 进"Waiting on you"。
  - "Claude doesn't post each step a thread takes, so a thread that shows as running with no new messages ... is usually still working."
  - thread 撞到用量上限时默认等重置后继续；上下文用满时可以自动续到新会话；协调者对话卡住有"Restart Claude"按钮，正在写的回复会丢，thread 不受影响。
  - 排障是让协调者读每个 thread 再汇总："Claude reads each thread and answers in the conversation."定期自动检查的机制没查到。
- **费用**："Claude uses tokens of its own reading what threads report and deciding what to do next."；"You reach your usage limits sooner with a project than with a single session."没给倍数。

### 2.2 《Building always-on agents》的补充

这篇讲单个常驻 agent，没有协调者这一层。[claude-projects-always-on.md](./claude-projects-always-on.md) 第 3 节已有主体，这里只补和本次问题有关的。

- 一次 run 有三种结局：发消息、保持安静、延迟调用。"start quiet and then earn more of the user's attention"。
- "Most agents should start as a single agent"，任务"broad enough to justify the extra tokens"才拆分。
- 自建时定时器存在单独的表里，到期由调度器往收件箱加事件；托管版的定时部署"starts a session directly without going through the inbox"。

### 2.3 Claude Code 的 agent teams

官方文档，实验功能。

- **结果**：成员做完自动通知 lead，带最终回答："when a teammate finishes and stops, it automatically notifies the lead and includes its final answer in the notification."通知在 lead 上下文里的角色、静默机制，没查到。
- **用户直接说话**：可以，"You can also talk to any teammate directly without going through the lead."lead 知不知道用户说了什么，没查到。
- **台账**：
  - 任务清单是文件（`~/.claude/tasks/{team-name}/`），状态有 pending、in progress、completed，可以设依赖，领任务用文件锁。
  - 团队配置和每个成员的信箱也是文件（`~/.claude/teams/{team}/config.json`、`inboxes/{name}.json`）。
  - 每轮往 lead 的上下文里放什么，没查到。
- **派给谁**：由模型定，用户可以指定。建议 3 到 5 个成员，"There's no hard limit"。lead 显式分配，或成员自己领下一个没被阻塞的任务。空闲成员还能接着派活。
- **lead 的工具**：lead 就是主会话，有全套工具，没有"只协调不执行"的限制；文档提到"the lead starts implementing tasks itself instead of waiting for teammates"，要提示它等。
- **出错**：成员这一轮以 API 错误结束时通知 lead 并带出错文字。文档承认"Teammates may stop after encountering errors instead of recovering."，任务状态可能滞后、要人去推一下，lead 也可能过早认为做完了。
- **费用**："token usage scales with the number of active teammates"。

### 2.4 Claude Code 的子 agent、后台会话和跨会话消息

- 后台子 agent 的结果作为完成通知在之后某一轮送达，"is marked as an automated event rather than a message from you."通知的实际格式见 [agent-background-subagents.md](./agent-background-subagents.md) 2.1 节（实测）。
- 后台会话（agent view，研究预览）：用户可以在面板里回复或接入完整对话；对正在运行的会话，"Other replies join the session's message queue instead of interrupting the response."
- 跨会话消息：一个会话可以给别的会话发消息；对方空闲时开一轮，忙时在工具调用之间读到；消息标明"came from another session, not from you"，不能批准权限。
- 命名的子 agent 可以按名字续上；系统检查名字是否还指向原来的 agent，不是就拒绝发送。
- 后台子 agent 遇到 API 错误时标为 failed，主对话收到带错误名和它最后输出的消息；到轮数上限时输出标为 partial，可以续做。
- 协调者知不知道用户直接对子 agent 说了什么，没查到。

### 2.5 Claude Managed Agents 的多 agent 和会话线程

官方文档，测试版。读的是德文版，本小节没有英文原话。

- 子 agent 的线程各有事件流。主线程里出现 `agent.thread_message_received`（子 agent 向主线程的 agent 报告或提问，带 `from_agent_name` 和 `content`）和 `agent.thread_message_sent`（主线程发给子 agent 的任务或追问）。
- 主线程只看到子 agent 的开始、结束和权限请求这类阻塞事件，看不到它的全部活动。
- 被打断的子线程不发它本来在一轮结束时要发的报告，主线程的 agent 这时不会自己再开一轮。
- 用户能从子线程自己的事件流读到它的推理和工具调用，能打断它；子线程需要用户批准的工具调用会镜像到主线程。文档写客户端不往子线程里发消息。
- 没有台账。线程是接口上的资源，带状态（running、idle、terminated）、父线程编号和用量。
- 派给谁由模型定，可以限定名单。子线程一直在，直到归档，所以能追问。委派只有一层。一个会话最多 25 个子线程，空闲的也算，归档只能在空闲时做。
- 出错：线程有生命周期事件；限流或过载时线程自己的流里出现错误事件，带重试状态。
- 所有线程共享一个会话预算，到上限时各线程独立暂停。

### 2.6 Anthropic 讲多 agent 的文章

- 《Building multi-agent systems: When and how to use them》（2026-01-23）：编排者加子 agent 的模式里"each subagent ends after one bounded task"，只返回提炼后的发现；agent teams 模式是"teammates that persist across assignments"。开销"typically use 3-10x more tokens ... for equivalent tasks"，来自重复的上下文、协调消息和交接时的摘要。文章没有讨论用户直接和 worker 说话，也没有给复用还是新建的建议。
- 《Building agents: When to fold subagents into your main agent loop》（2026-10-22）：每次调用交回的是"a lossy summary"；一个客户改用单 agent 循环后快了约 2 倍。
- 《How we built our multi-agent research system》（2025-06-13）这次没有重读，内容见 [agent-background-subagents.md](./agent-background-subagents.md) 4.6 节。

---

## 3. 面向消费者的常驻个人 agent

这几家是闭源的，内部怎么做多数查不到；下面是官方文档和帮助页写明的行为。

### 3.1 OpenAI dots

- **结果怎么到用户**：
  - 后台任务向 dot 汇报，再由 dot 决定带什么给用户（转述，不是页面原话）。主对话里会列出活跃的任务并概述进展。
  - 用户可以定"哪些结果值得通知、哪些决定要我拿主意"："Tell it which results deserve an update and which decisions need your input."
  - 定时任务可以设成只在特定条件下才发消息。
  - 结果以什么身份进 dot 的上下文，没查到；官方只说上下文包括"当前对话、相关的记忆、工具或委派工作的结果"。
- **用户进执行会话**：能。桌面端在 dot 的 Activity 里打开某个任务，能看"progress, results, or requests for input"，也能直接给指示。dot 自己也能"check results and send follow-up instructions to tasks it created"。用户在任务里说的话 dot 怎么知道，没查到。
- **dot 记什么**：dot 有自己的笔记（偏好、决定、进行中的工作），"These notes are separate from ChatGPT's saved memory and are not a complete transcript"；每次交互的上下文是"a selection, not a full history"。台账字段、压缩或换会话，没查到。
- **派给谁**："Each new task has its own conversation"，只拿到 dot 给的指示和上下文。由谁决定、依据什么，没查到。并发上限页面没写。
- **dot 自己的工具和模型**：dot 自己有云电脑和浏览器，能直接做事，也能派给 Work 或 Codex。"a dot can draw on different models for different parts of its work"。
- **定时和事件**：时间和支持的事件都能触发；"Scheduled runs and updates appear in the conversation"。在哪个会话里跑，没查到。
- **出错**：阻塞时（等审批、登录、连接）请求出现在 Activity 里。"A completed run doesn't by itself confirm that the requested result was achieved."暂停只停主任务，委派出去的任务和定时的运行要分别停。卡住的检测没查到。
- **费用**：和 dot 聊天在部分套餐上不计入额度；dot 启动或管理的 Work、Codex 任务照常计入那两个产品的额度。

### 3.2 Manus

- **结果怎么到用户**：并行任务"Each task has its own chat and its own result."主任务能"check progress, read each task's result, and send changes to one task or to all of them"。Wide Research 由主控把完成的子任务合成一份。
- **用户进执行会话**：能，从链接或侧栏打开每个任务，"Give feedback in that task only."主任务不自动知道："No task can read another task's chat unless the main task reads it for you."需要审批的动作要在那个任务里批，"The main task cannot approve actions for another task."
- **共享的上下文**：靠 Project（共享的指示、文件、连接器），文档建议把笔记、决定存成 Project 的文件。Project 的指令更新后下次发消息时生效，文件更新只对之后新建的任务生效。
- **派给谁**："Manus works in the current task by default, so you must ask for separate tasks."新任务"does not see the chat history of the main task"，只带简报和 Project 的上下文。并发上限没写。
- **定时和事件**：Automations 可以选"continue in the same task"或每次新开（"Choose a new task when each run should be independent."）。结果在 Updates 视图里，每条有自动化的名字、时间、状态和简短摘要。
- **出错**：自动化出错在 Updates 里看；"A trigger can pause after the same failure repeats across several checks."
- **费用**：每个任务各自消耗额度；定价页建议"combine related tasks into a single request"。

### 3.3 Grok Bot

- **结构**：一个账户下有多个 Bot，各有自己的对话；主 Bot（primary）"checks in on its own and coordinates your other Bots"。Bot 之间发的是异步消息，接收方"wakes, handles the request, and can reply later"。
- **结果怎么到用户**：每个 Bot 在自己的聊天里回复；用户不在时"it keeps going and notifies you when it's done"。每个 Bot 能单独开通知，做完或在等用户时提醒；侧栏有"Needs attention"。主 Bot 的主动检查没事时保持安静。
- **用户直接说话**："A direct message from you takes priority over background work and can redirect the current turn."用户在一个 Bot 里说的话别的 Bot 怎么知道，没查到。
- **记什么**：每个 Bot 自己记偏好、规则、带日期的工作日志和摘要，"without replaying every prior message"；姓名、时区等在所有 Bot 之间共享。
- **新建还是已有**：已有的 Bot 可以"suggest or create a focused Bot for a job that needs a long-lived owner"；"Start a new thread or Bot when the work becomes a different long-lived job."
- **工具和模型**：每个 Bot（包括主 Bot）都有云电脑和命令行，能直接执行。没有模型选择器，"Grok Bot picks the model for each task"。
- **定时和事件**：例行任务属于某个 Bot，定时（最短间隔 5 分钟）或事件触发；每个 Bot 最多 50 个。事件没有匹配时不运行也不通知。
- **出错**：失败的例行任务在运行历史里显示原因；超过速率上限直接失败、不重试；Bot 正忙时定时的运行等一会儿再试。
- **费用**：和其他 Grok 产品共用每周的额度；"An hourly schedule... or a Slack trigger on a busy channel can use a week of usage in a day."

### 3.4 Gemini Tasks、Perplexity Computer、Meta Muse

- Gemini Tasks：任务在云端运行，"Each task has a thread"；"You can have at most 15 tasks running at a given time."
- Perplexity Computer：任务在后台运行，可以打开单个任务看进度；额度用完时"active tasks pause (not cancel)"。
- Meta Muse：官方公告只说"comes back when something changes or when it needs approval"，有完整的活动记录；子 agent、并发的说法只见于新闻转述（二手）。

---

## 4. 开源的 agent 和框架

OpenClaw 读的是提交 `59aa0527cd`，Hermes 是 `96b7b89719`（2026-12-11），Letta 文档是官方 Markdown 镜像 `b583b1d135`，Agent Zero 是 `a6e41ca533`，LangGraph 是 main 分支。定时任务的部分转引自 [agent-scheduled-tasks.md](./agent-scheduled-tasks.md)。

### 4.1 OpenClaw

- **结果**：
  - 子 agent 做完后，结果作为"父会话里的一次内部完成事件"进入父方的上下文，字段有来源（subagent 或 cron）、会话编号、类型和任务标签、状态（由运行结果决定，"not inferred from model text"）、结果（子 agent 最后一条完整可见的回复），末尾是耗时、token 和估算花费。
  - 源码里这段话以"A completed subagent task is ready for parent review"开头。系统提示写"treat a child completion as the end of that run, not proof that the delegated user goal is complete"。
  - 父方这一轮可以回 `NO_REPLY` 或不出可见文字，由它决定要不要告诉用户。子 agent 自己回 `NO_REPLY` 或空输出不算交了结果。
- **用户直接说话**：默认的隐藏子 agent 只读；设成可见的会话可以直接输入；绑定到聊天线程时，用户在线程里的后续消息直接进子会话，父方知不知道，文档没说。
- **台账**：`subagents list` 和 `sessions_list` 是给模型的工具，列出运行、状态、父子关系等；是否每轮注入上下文，没查到。系统提示要求"do not poll `subagents list` / `sessions_list` in a loop"。主会话默认不自动重置，靠压缩。
- **派给谁**：渠道到 agent 由配置里的绑定决定，文档写没有通用的"路由 agent"。派子 agent 由模型调工具。运行中的"Do not re-spawn, re-send, or poll to wake them"。默认 60 分钟后自动归档。同时执行 8 个、同时存在 5 个、深度 5。
- **主 agent 的工具和模型**：主会话的提示默认要它"stay responsive, use hidden sub-agents for internal legwork"；主 agent 本身有全套工具。官方建议子 agent 用便宜的模型。
- **出错**：状态为 failed 或 timed out，父方自己决定告诉用户、接着做还是重派。崩溃后运行中的不恢复，父方收到"被打断、执行情况未知"的状态。

### 4.2 Hermes Agent

- **结果**：
  - `delegate_task` 默认在后台，结果作为新消息进父会话，开头是 `[ASYNC DELEGATION COMPLETE — <id>]`，带目标、状态、耗时和摘要；只在父方两轮之间送达。"Only the final summary enters the parent's context"。
  - 看板（Kanban）：聊天里建的任务默认订阅，做完时目标 agent 既收到一条消息，也真的跑一轮。
- **用户直接说话**：不能直接和子 agent 聊，只能排队插话；看板的 worker 只能在任务上留评论，下次运行时读。
- **台账**：`delegate_task` 的列出动作返回在线的子 agent，不每轮自动注入。看板每个任务一行，存在单独的数据库里，字段有标题、正文、负责人、状态（triage、todo、ready、running、blocked、review、done、archived）、优先级、模型覆盖。网关会话不因空闲自动重置，只靠自动压缩。
- **派给谁**：看板任务的负责人由建任务的编排者模型指定；自动模式按各 agent 的描述分派，认不出的落到默认负责人。子 agent 做完后可以接着用。并发 10；看板按内存推算，2 到 8。
- **编排者的工具和模型**：看板文档写"A well-behaved orchestrator does not do the work itself"。官方推荐编排者用前沿模型、worker 用便宜的。
- **出错和卡住**：失败时结果带状态，平台另发一行失败通知。轮间 450 秒、工具内 1200 秒无进展就中断。看板的分发器回收失效的认领，心跳超过 4 小时没更新就回收，连续 2 次启动失败自动标为 blocked。
- **费用**："the workers are where the vast majority of tokens are spent"。

### 4.3 Letta

- Letta Code 的 `Agent` 工具默认在后台，做完时把一条 `task_notification` 放进父对话的消息队列，带任务编号、状态、摘要、结果和用量。
- 已经退役的旧服务端有三个跨 agent 发消息的工具（同步等回复、单向不等、按标签群发）；对方收到的是 system 角色的消息，开头写明来自哪个 agent、回答会交给发送方。
- 一个 agent 可以有多个对话，共享同一份长期记忆。旧版的共享记忆块可以让 supervisor 和 worker 共用一个任务队列（"Supervisor writes tasks, workers read and update status"）。
- `Agent` 工具可以指定已有的 agent 或接着已有的对话。
- 用户直接进子 agent 的对话、静默机制、并发、费用，没查到。

### 4.4 Agent Zero

- 子 agent 的结果是工具结果（同步调用）。提示要求上级"Answer from the subordinate's output if it satisfies the request"。
- 子对话在侧栏有标签，用户能对运行中的子对话插话；上级怎么知道，没查到。
- 续用还是新建由模型在调用时选；提示规定和自己角色相同的活自己做。
- 定时任务有专用的对话，到点写入用户消息，不经过任何协调者。
- 上级被取消会连带取消子 agent；只停子 agent 时上级得到一个可修复的错误。

### 4.5 LangGraph 的 supervisor 和 swarm

- supervisor 库：worker 的结果按 `output_mode` 交回，默认只有最后一条消息。`create_forward_message_tool` 让 supervisor 把 worker 的最后一条消息原样作为输出，不改写，"saves tokens for the supervisor"。
- swarm：用 `active_agent` 记着当前接手的 agent，用户下一轮的话直接给它。
- LangChain 现在的建议："We now recommend using the supervisor pattern directly via tools rather than this library for most use cases."
- 官方对比表：子 agent 模式下一次性任务 4 次模型调用；重复请求时有状态的模式（移交、skill）比子 agent 模式省 40% 到 50% 的调用。

---

## 5. DeepSeek Super-agent 原型的补读

原型是 `deepseek-ai/dsh-superagent-prototype` 的提交 `8c32a9d`，仓库只有这一次提交。原型里 Router 叫主 Session（orchestrator），worker 叫执行器（Executor），任务单叫工单（Ticket），外部事件叫 Trigger。概要见 [super-agent.md](./super-agent.md) 第 3 节，这里只写它没写到的。原型面向一个 GitHub 仓库的团队协作，不是个人助手。

### 5.1 Router 的提示词

提示词由多份文件拼成（`prompts/` 下的 `orchestrator.md`、`shared.md`、`dispatch.md`、`subscriptions.md`、`replies.md`、`admission.md` 等）。

- **角色**："You are the orchestrator: assess and route requests for the deployment's repository."；"Workers investigate and implement; never add implementation plans."；"Keep progress internal."主 Session 只做四种决定：接新活（accept）、挂到已有工单（attach）、人明确要求时停（stop）、忽略（ignore），另外转达 worker 的报告。
- **新建还是挂到已有的**：
  - "Attach only when the message points at that ticket explicitly: it quotes or links the ticket's PR or Issue, its source message or its acknowledgement, or it refers to the change just made and exactly one ticket fits."
  - "A message on a similar subject is a new request: accept or ignore it, never attach it."
  - 理由："A duplicate ticket can be closed; a wrong attachment subscribes the ticket to the whole thread and stays."
- **不改写需求**："Do not expand a request's scope, add implementation plans, acceptance criteria or policy checklists: workers derive requirements from the original source."路由时附的备注最多 30 词，只写路由的背景或人明确的约束。
- **已有工单上的追问**：由订阅直通送到 worker，worker 自己决定做还是交回。Router 只收到 `follow_up` 通知，"do not forward it a second time."
  - 订阅怎么来的："Accepting a ticket subscribes every thread of its triggering triggers; binding a ticket PR subscribes the PR thread."
  - 归属由 worker 把关："A person's message that reaches a ticket on one of its own threads is not assessed: the ticket's worker decides whether it belongs to the ticket and hands back what does not"。
  - 交回的消息带着理由重新成为 Router 的候选："accept, attach it elsewhere or ignore it, never attach it back."
- **原话原样带过去**："The host always includes the original trigger reference independently of the note."；"Use the actual source trigger ID, not your own rewrite or a worker summary."例子："Could we add a dark mode?"要按原话到 worker 手里，不带 Router 选的配色方案。
- **选目的地用什么**："Use trigger IDs, thread identifiers, ticket summaries and worker reports to select the destination."；"Never read detailed transcripts to invent a plan."
- **怎么回复用户**：
  - 只在 worker 报 ready 或有要人决定的具体问题时才回复。"Ordinary progress remains internal."
  - 回复要重写："it must not forward the report or compress it point by point."默认一句：结果、链接、必要的下一步。
  - IM 里"100 words is a hard ceiling, not a writing target."，更长的消息传输层会拒绝。
- **什么时候不回复**："Default to silence while working."意图不明时"ignore quietly and let subsequent messages establish it; do not ask humans to confirm routine chatter."
- **不等待**：报告、通知、新消息都会自己到达，"never wait for them with sleep, polling or job waits; end the turn when nothing is left to do."代码里另有守卫，拒绝 `sleep` 和过长的等待。
- **不自己查技术细节**："do not follow context references, read code or logs, assess technical scope, design a solution or investigate blockers yourself."这是提示词规则，不是工具限制。
- **压缩以后**："Check ticket summaries after compaction to avoid duplicate work."

### 5.2 工具

- Router 的应用工具：
  - `orchestrator_read`：按资源名读，带分页。
  - `orchestrator_route`：一次给 1 到 20 条决定，每条有种类、触发编号、工单编号、标题、给用户的确认语（最多 100 词）、备注（最多 30 词）、忽略的理由。各种类要哪些字段由代码检查，一条被拒不影响其他。
  - `orchestrator_reply`：用途分回答、结果、要人注意三种；结果要求工单已经 ready，要人注意要求工单当前有结构化的提问。代码会拒绝汇报进展的消息。
  - 另有重试工单、向没报告就结束的 worker 要状态、给 worker 带一句别处的事实（最多 100 词，不授予权限）、把触发重新送去评估、退订线程，以及几个配置类工具。
  - dsh 自带的 bash、read、skill、后台作业工具还在；写文件和编辑被关掉；没有子代理、网页、定时任务、向人提问。
- worker 的应用工具：读自己的工单、确认请求、退出无关的订阅、为了上下文跟随某个线程、把超出范围的消息交回、报告（状态分 progress、ready、blocked、failed、dropped，可以带要人做的事）。另有全套干活的工具（读写、bash、网页搜索、子代理等）。worker 没有向人提问、建定时任务、给别的会话发消息的工具。

### 5.3 worker 向 Router 汇报

- **什么时候**：普通进展只更新内部记录，"never wake the orchestrator"。会送进 Router 的是 ready、blocked、failed、dropped，对某条追问的回答，以及带结构化提问的报告；提问可以在 worker 还在干活时就送。一轮结束时没有后台作业，宿主自动报 waiting。
- **格式**：JSON 文本，没有固定的开头标记，靠 `kind` 区分：`worker_report` 带工单卡、状态、摘要（最多 600 字符）和读完整结果的入口；`worker_attention` 带提问。
- **怎么进 Router**：作为排队的消息插进 Router 当前这一轮（steer）；带幂等编号，先落库再投递，失败按退避重试。消息的角色（用户还是系统）没查到。
- worker 的提示词要求："The orchestrator owns IM delivery; do not send a second IM message yourself."有要人决定的问题时用结构化的字段，不要只写在摘要里干等。

### 5.4 领域模型

存储是一个 SQLite 文件。

- Trigger：来源、所属线程、发起者、是不是人、是不是点名、时间、文字。文字和附带数据当作不可信数据。
- Thread：键、订阅它的工单列表、只为上下文跟随的那部分、待处理的触发等。订阅没有单独的类型，就是 Thread 上的工单列表，多对多。
- Ticket：标题、授权（强度、依据、发起者、范围）、渠道、结束信息、当前的提问、派工列表、输入、未投递的输入、来源触发、执行信息（会话名、目录）。
- Assignment（派工）：状态（pending、running、ended）、起止时间、结束原因、报告。

### 5.5 Router 上下文里的任务卡片和链式召回

- 提示词里没有常驻的 worker 名单。Router 看到的是随每条候选消息到达的卡片。
- 候选卡带：触发卡、最多 8 个相关工单、工单总数等。
  - "相关"指这条线上已有的工单，没结束的在前、新建的在前，取前 8 个（`src/app/cards.ts` 的 `relatedTickets`）；另有消息里提到的 PR、Issue 所对应的工单（`referenced_tickets`）和这条消息已经送达的工单（`delivered_to`）。
  - 是按线和链接挑的，源码里没有按内容相似度检索的步骤。
  - 卡片里没有合适的时："read tickets with orchestrator_read to look up open and ended ones before deciding."
- 工单卡上的状态有 13 种：等人验收、等人回答、等人审查、卡住、失败（这五种是在等人）、在做、排着队、闲着、完成、已合并、已关闭、放弃、被人停掉。
- 内联的内容：工单卡有编号、标题（Router 接活时起的）、状态、当前的提问、最近一次报告摘要的前 160 字符和读取入口；触发卡有 160 字符的预览；线程窗口是开头 5 条加触发前后各 5 条。
- 放在外面的：其余消息只给 50 字符的存根，按编号展开。
- 召回用同一个读取工具，资源有工单列表、线程、触发、单个工单及其派工、输入、结果、执行记录。"Every id a page shows reads through one of these, so a Session walks from one object to the next."

### 5.6 worker 的生命周期

- 每个工单一个持久的会话和一个目录；重试、重启是在同一个会话里开新的派工。
- 结束：没有 PR 的 ready 报告、dropped、工单开的 PR 全部关闭。结束后订阅保留，人在它的线程上说话可以恢复（人停掉的除外）。
- 同时最多 3 个（可设 1 到 16），另留 1 个槽位给人的消息或状态查询。交给人以后（ready、提问、blocked、failed）立即让出槽位；一轮结束时还有后台作业的继续占着，最多再跑 30 分钟。
- 第一条消息带标题、最多 1500 字符的派工文字和来源触发卡。

### 5.7 出错处理和检查

- 暂时性失败（超时、限流、5xx、连接问题）自动重试 3 次。
- 报 blocked 或 failed 以后不再自动输入；人可以直接在会话里继续，或者让它重试。
- 宿主重启时，运行中的派工以"宿主已重启"结束，新派工带着恢复说明，要求先检查现状再重复对外的操作。
- 另有一个每小时的外部检查，只看服务是否存活。
- 没有评估 worker 进展或方向的机制。文章 2.6 节的 Watchdog 是这样的机制，原型没有做。

### 5.8 人直接和 worker 说话；面板

- 能直接说话："A person can also start a turn by writing directly in the Executor Session."这时 Router 知不知道，没查到。
- 面板是本机的网页，不是聊天窗口：显示需要人处理的工单、系统问题、活动数、执行器的负载；每个工单的状态、待投递的输入和派工；能重试、能停。

### 5.9 Router 跑久了

- 主会话只有一个，启动时确保存在。没有查到轮换、定期重开或摘要续接的代码。
- 压缩靠 dsh 的插件，另把超过 8192 字符的工具结果裁成头 4096、尾 1024。
- 文章：Router 放不下所有任务的完整历史，靠链式召回缓解；跨月的长期记忆是主要瓶颈。

### 5.10 事件先进哪

- 属于已订阅线程的事件由程序直接交给订阅它的 worker，不经 Router；没人订阅的才由 Router 研判。
- 机器人和 CI 的消息只能作为已有工单的上下文，不能授权新活。
- 原型里没有"定时器"这种事件来源；"N 小时无人认领"这类条件被设计成一个普通的事件来源。

### 5.11 实验数据和模型

- 文章的消融实验（每次约 300 条消息、其中约 20 条工作请求，每种方案 5 次）：Super-agent 的完成时间 p50 是 12.4 分钟、p95 是 15.7 分钟；单个会话加中性提示词 p95 是 29.5 分钟。去掉直通后完成时间基本相同，Router 的决策多约 30%，缓存读取 token 多约 37%。原话"trading more token consumption for shorter and more stable completion times"。
- 文章说 Router"using a lighter model can often balance speed and effectiveness"，worker"usually requires the most capable models"。原型里 Router 和执行器的模型可以分开设，没有费用估算。

---

## 6. pi-durable 1.5.0 和 TGA 现有代码（本地核实）

路径缩写：D 指装好的包 `node_modules/@earendil-works/pi-durable/dist`，S 指本地 pi 克隆的 `pi/packages/durable`。读的是类型定义、README 和 TGA 源码，没有另外跑实验。

### 6.1 每个对话单独的工具、说明、模型

- 任何对话都能用 `configure()` 改自己的配置：模型、思考级别、选用的扩展（加、减）、去掉工具、给模型看哪些工具、一段说明（`instructions`）、工作目录、一轮最多几次工具调用（D/harness/types.d.ts:428-447、:749）。
- 钩子可以只对部分对话生效：只在那些对话里选用它所在的扩展（S/README.md:665）。
- TGA 的子 agent 已经这样做：建子对话时去掉 `note`、`edit_tga_md`、`schedule`、`subagent` 四个工具，加一段说明（`src/server/subagent/tool.ts`，SPEC 3.17）。

### 6.2 送消息：标记、插话还是排队

- 送一条输入时可以另给它一个条目类型和数据（类型不能以 `pi.` 开头）；模型照样把内容当用户消息读，条目上留着类型和数据（D/harness/types.d.ts:41-42，S/README.md:577-591）。
- 任务送进去的消息，条目上带这个任务的编号（`byTaskId`）（D/harness/types.d.ts:105-110）。
- 对方正忙时三种处理：插进当前这一轮（steer）、排到这次回答之后（followUp）、拒绝。另有"对方闲着时拒绝"，这样的消息不会自己开一轮（D/harness/types.d.ts:34-40）。
- 还能直接写一条只有类型和数据的条目，不给模型看，只用来显示（S/README.md:538）。

### 6.3 回答完以后的钩子

- `afterRun`：一次回答完成、回答已提交、这一轮的输入都结算以后调用，能要求建后台任务（D/harness/types.d.ts:916-925，S/README.md:669-701）。
  - 拿得到这一轮的第一条、回答、最后一条的条目编号，能读这一轮的全部条目。
  - 回答出错或被中止时不调用。
  - 它建的任务结束之前，这个对话一直算忙；这期间来的消息排队，任务结束后开始下一轮。
  - 发消息的一方等到的是回答本身，不用等这些任务。
- `onYield`：模型给出最终回答时调用，可以追加一条用户消息让这一轮继续（D/harness/types.d.ts:910-913）。
- 钩子里读条目只读得到钩子所在对话的；要读别的对话的条目，得在任务的提交里读（`src/server/relay.ts` 的 `report` 就是这样读回答的）。

### 6.4 宿主能看到什么

- 宿主可以订阅任意对话的结构化视图，也可以订阅整个任务图（每个活着的任务、它的归属、状态、拥有的对话）（D/harness/types.d.ts:852-868）。
- 所有对话的用量可以合计（同上:850）。

### 6.5 TGA 现有的部件

- 送信部件 `tga.relay`（`src/server/relay.ts`，SPEC 3.17）：往一个对话送一条消息、等这一条的回答、送回另一个对话；有截止时间；重启后用同一个请求编号重送，不重复；被中止或撤回的不送回；出错、超时各有写法。现在只给子 agent 用，默认时限 30 分钟、最多 2 小时。
- B-7 实测过：两条消息落进同一轮、被同一个回答答复时，两个回执都是完成，指向同一条回答，送回时按回答的条目编号去重，只送一次（[phase-b-7.md](../phases/done/phase-b-7.md) 第 393 行）。
- 列出对话（`src/server/conversations.ts`）：每个无归属的对话的标题（第一条用户消息的前 50 个字）、是否在回答、最近活动时间；子对话不列。
- `/tasks`（`src/server/tasks.ts`）：所有对话里还在等的定时任务、在跑的后台命令、在干活的子 agent。
- 定时任务、后台命令、子 agent 送来的消息现在都是普通的用户消息，靠开头那行认（SPEC 3.15 至 3.17）；记忆整理按提交记录把它们从"用户原话"里排除（SPEC 3.19）。
- 压缩用 pi-durable 的默认设置（SPEC 第 1 节）。
- 笔记分全局和对话独享两层，所有对话都能写全局（SPEC 3.14）。

---

## 7. 与 TGA 相关的待讨论问题

背景（已经定下的，见 DECISIONS）：

- Router 也是 agent，和所有 worker 在同一个后端进程里，共用 tga.db；`/new` 建的对话就是 worker（2026-12-05）。
- Router 用工具给 worker 发消息，worker 的最终回答由后台任务自动投回 Router（2026-12-05）。
- Router 只收发消息、给 worker 派活，自己不做任务；所有消息和事件都经 Router 告诉用户（2026-12-11）。
- 开发者可以经 Router 交代工作，也可以直接进某个 worker 的对话（2026-12-03）。
- 渠道只是窗口，"当前对话"由客户端记；原始日志只追加（AGENTS.md 架构约束）。

问题，按依赖排序：

1. **Router 是哪个对话**：用根对话 #1，还是新建一个？已有的对话（现在都是 worker）怎么办？相关事实：任何对话都能单独改工具和说明（6.1）；Super-agent 原型的主会话只有一个、启动时确保存在（5.9）。
2. **Router 的工具、模型和说明**：
   - 给不给执行类工具（读写、bash、网页）？相关事实：Super-agent 原型关掉了写文件、留着 bash 和读，"不读代码"只是提示词规则（5.1、5.2）；Claude 的 agent teams 的 lead 有全套工具，文档承认它会自己动手（2.3）。
   - 用和 worker 一样的模型，还是另配？轻的还是强的？相关事实：Super-agent 的文章建议轻的，Hermes 建议强的，Claude Projects 让用户各选各的（1 的第 5 条）。
   - Router 带不带 TGA.md、笔记、`recall`、skill？
3. **派活**：
   - 派给已有的 worker 还是新建，谁定、依据什么？相关事实：Super-agent 原型默认新建、明确指向才并过去；Claude Projects 由模型定、用户能改规则；Manus 默认不拆（1 的第 4 条）。复用的 worker 上下文越来越长，每次请求更贵（2.1）。
   - Router 怎么知道有哪些 worker、各自在做什么：每轮列出全部、只列相关的几个，还是给一个按需查的工具？相关事实：Super-agent 原型每条新消息附最多 8 个相关工单的卡片，其余按需读（5.5）；TGA 的列出对话现在只有标题、忙不忙、最近活动时间（6.5）。
   - 派活的消息写什么：原话照转，还是 Router 改写？相关事实：Super-agent 原型禁止 Router 扩写需求，备注最多 30 词（5.1）。
   - 同时最多几个 worker 在干活（1 的第 4 条）？
4. **worker 的结果怎么回 Router**：
   - 什么时候回：只在答完时，还是中途也回？相关事实：Super-agent 原型的普通进展不唤醒 Router（5.3）；TGA 的送信部件是每条消息等一个回答（6.5）。
   - 回的是全文、摘要，还是摘要加读全文的入口？相关事实：Super-agent 原型的报告摘要最多 600 字符，另给读取入口；TGA 的子 agent 送回最后的回答，最多 2 万字（5.3、SPEC 3.17）。
   - 送回的消息用什么标记：照现在靠开头一行，还是另起条目类型（6.2）？
   - 时限：worker 的活可能比子 agent 长，30 分钟到 2 小时够不够？到时限要不要停下 worker？
5. **Router 怎么告诉开发者**：
   - 转述、原文，还是只说一句加"去 #N 看"？相关事实：Claude Projects、Super-agent 原型都重写、不转原文，完整结果留在执行会话里（2.1、5.1）；LangGraph 有原样转发的选项，理由是省协调者的 token（4.5）。
   - 什么时候可以不出声（5.1、4.1）？要不要让开发者用一句话调汇报的频率（2.1、3.1）？
6. **开发者直接在 worker 里说的话**：Router 要不要知道，怎么知道？相关事实：
   - 只有 Manus（按需去读）和 Super-agent 原型（线程里的追问只给一条通知）写了做法，其余产品没查到（1 的第 2 条）。
   - pi-durable 有回答完以后的钩子，能在每一轮答完后建任务；出错或被中止的那一轮不触发，任务结束前 worker 算忙（6.3）。
   - 开发者的消息和 Router 的消息落进 worker 的同一轮时，回答只送回一次（6.5）。
   - worker 自己的定时任务、后台命令、子 agent 引出的回答，是同一类问题。
7. **Router 的记忆和上下文**：
   - Router 记什么（各 worker 在做什么、做到哪、类似的请求交给了谁），记在哪：靠对话历史加压缩，记成笔记或文件，还是由程序维护一份台账？相关事实见 1 的第 3 条。
   - Router 是一个一直不换的对话，压缩以后怎么不重复派活？相关事实：Super-agent 原型的提示词要求压缩后先看工单摘要（5.1）。
8. **定时任务、后台命令和子 agent 的消息**：
   - 定时任务到点还是直接送进建它的 worker，然后把回答交给 Router 吗（DECISIONS 2026-12-11 的设想）？相关事实：多数产品的定时任务不经过协调者（1 的第 6 条）。
   - Router 自己能不能建定时任务？
   - worker 和子 agent 的区别：worker 进 `/list`、能记笔记、不归任务管，还有别的吗？
9. **笔记和记忆整理**：全局笔记要不要收紧成只有 Router 和记忆整理能写（DECISIONS 2026-12-10）？Router 对话里的话，记忆整理怎么对待（开发者在 Router 里说的是原话，Router 转述的 worker 结果不是）？
10. **出错、超时、卡住**：worker 出错或超时，Router 收到以后自己重试、换一个 worker，还是只告诉开发者？要不要检查 worker 有没有卡住？相关事实：Super-agent 原型报错后停下等人，没有进展检查；Hermes 有无进展中断（1 的第 7 条）。
11. **CLI**：打开后默认进 Router 吗？在 Router 里怎么看各 worker 的状态、怎么跳进去（现在有 `/list`、`/switch`、`/tasks`）？Router 派活、worker 回报在两边各显示成什么样？
12. **费用**：每件事多一层 Router 的请求。要不要让简单的问题由 Router 直接答（Claude Projects"answers quick questions in place"，2.1），这和"Router 自己不做任务"怎么划界？
13. **小阶段怎么拆、完成标准**：阶段 C 拆成几个小阶段，每个小阶段在服务器上用真实模型怎样算做完？

---

## 8. 出处

Anthropic：

- [Claude Projects 文档页](https://code.claude.com/docs/en/claude-projects.md)、[博客](https://claude.com/blog/projects-redesigned)（2026-09-17）、[Routines](https://code.claude.com/docs/en/routines.md)
- [Building always-on agents](https://claude.com/blog/building-always-on-agents)（2026-11-13）
- [agent teams](https://code.claude.com/docs/en/agent-teams)、[sub-agents](https://code.claude.com/docs/en/sub-agents.md)、[agent view](https://code.claude.com/docs/en/agent-view.md)、[cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging.md)
- Managed Agents（德文版）：[multiagent-orchestration](https://platform.claude.com/docs/de/managed-agents/multiagent-orchestration)、[session-threads](https://platform.claude.com/docs/de/managed-agents/session-threads)、[workflow-runs](https://platform.claude.com/docs/de/managed-agents/workflow-runs)；[工程博客](https://www.anthropic.com/engineering/managed-agents)（2026-04-08）
- [Building multi-agent systems: When and how to use them](https://claude.com/blog/building-multi-agent-systems-when-and-how-to-use-them)（2026-01-23）、[When to fold subagents into your main agent loop](https://claude.com/resources/articles/building-agents-when-to-fold-subagents-into-your-main-agent-loop)（2026-10-22）

面向消费者的产品：

- dots：[概览](https://learn.chatgpt.com/docs/dots.md)、[tasks-and-memory](https://learn.chatgpt.com/docs/dots/tasks-and-memory)、[controls](https://learn.chatgpt.com/docs/dots/controls)、[channels](https://learn.chatgpt.com/docs/dots/channels)、[帮助文章](https://help.openai.com/en/articles/20001530-getting-started-with-your-dot)、[发布页](https://openai.com/index/introducing-dots/)（2026-09-29，11-03 更新）
- Manus：[parallel-tasks](https://manus.im/docs/features/parallel-tasks.md)、[wide-research](https://manus.im/docs/features/wide-research.md)、[automations](https://manus.im/docs/automations)、[task-lifecycle](https://open.manus.im/docs/v2/task-lifecycle)
- Grok Bot：[文档](https://docs.grok.com/grok-bot/)下的 how-grok-bot-works、bots、chat-and-collaboration、skills-routines-and-automations、routine-triggers、initiative、faq 各页
- [Gemini Tasks 帮助](https://support.google.com/gemini/answer/17094710)、[Perplexity Computer 帮助](https://perplexity.ai/help-center/en/articles/13837784-what-is-computer)、[Meta Muse 公告](https://about.fb.com/news/2026/09/introducing-muse-personal-ai-agent/)（2026-09-08）

开源：

- OpenClaw（提交 `59aa0527cd`）：`docs/tools/subagents.md` 及其下的 `announce.md`、`tool-reference.md`、`operations.md`、`thread-bound-sessions.md`，`docs/concepts/` 下的 `session-tool.md`、`multi-agent.md`、`session.md`、`system-prompt.md`，[仓库](https://github.com/openclaw/openclaw)
- Hermes Agent（提交 `96b7b89719`）：`apps/docs/content/en/user-guide/features/` 下的 `delegation.md`、`kanban.md`（只读到前 10 万字符），`user-guide/sessions.mdx`，[仓库](https://github.com/NousResearch/hermes-agent)
- Letta：[文档镜像](https://github.com/letta-ai/letta-docs-md)（提交 `b583b1d135`）的 subagents、conversations、memory、shared-memory 各页；[共享记忆块的旧版指南](https://docs.letta.com/guides/agents/multi-agent-shared-memory)；已退役的 V1 服务端的 `multi_agent.py`
- Agent Zero（提交 `a6e41ca533`）：`prompts/agent.system.tool.call_sub.md`、`tools/call_subordinate.py`、`agent.py`，[仓库](https://github.com/agent0ai/agent-zero)
- LangGraph：[supervisor](https://github.com/langchain-ai/langgraph-supervisor-py)、[swarm](https://github.com/langchain-ai/langgraph-swarm-py) 的 README 和源码，[multi-agent 文档](https://docs.langchain.com/oss/python/langchain/multi-agent)

Super-agent：

- 原型仓库 [deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)，提交 `8c32a9dc5d72c033816c6a8110b37f40cf94fba4`：`README.md`、`docs/000` 到 `007`、`prompts/` 下各文件、`cordis.patch.yml`、`src/policy.ts`、`src/core/model.ts`、`src/app/tools/`、`src/app/cards.ts`、`notices.ts` 等（`docs/008`、`SETUP.md`、dsh 本体的源码没读）
- 文章的英文转载：[ChainCatcher](https://www.chaincatcher.com/en/article/2300676)

本地：

- `node_modules/@earendil-works/pi-durable/dist/harness/types.d.ts`、`pi/packages/durable/README.md`
- `src/server/relay.ts`、`src/server/conversations.ts`、`src/server/subagent/tool.ts`、`src/server/extension.ts`
