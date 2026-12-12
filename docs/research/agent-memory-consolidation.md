# agent 的记忆整理与自进化调研

**调研目的**

开始 B-10（记忆整理与自进化）之前，了解成熟的 agent 和记忆库什么时候从对话里提取笔记，谁来整理，怎么处理重复、冲突、过期和遗忘，怎么把做成的事写成 skill，哪些改动要人确认，怎么查来源、撤销和限制花费。同时在本地核实 pi-durable 1.5.0 现成的能力。

这里的"自进化"指 agent 从做过的事和用户的纠正里学到能复用的做法，写进笔记、长期偏好、操作手册或做事规范。调研不涉及训练模型或让 agent 修改自己的程序。本文只记录查到的做法和现有行为，TGA 要定的问题集中在第 7 节。

**范围**

- **编程 agent 和助手产品**　Claude Code、Codex、Gemini CLI、GitHub Copilot。
- **个人 agent**　OpenClaw、Hermes Agent、Letta、Agent Zero。
- **记忆库和框架**　Mem0、Graphiti 和 Zep、LangMem。Graphiti 的开源实现和 Zep 的云端行为分开写。
- **本地核实**　pi-durable 1.5.0 的压缩、任务、重启和用量，TGA 已有的笔记、子 agent、skill 和用量统计，以及 B-5 的真实模型评测。

**方法**

3 个子智能体分头读官方文档、官方仓库和论文原文。源码链接固定到提交或发布版本，没标日期的官方文档按 2026-12-12 读到的版本。根据代码推断的地方标"推断"，没能核实的在原处注明。第 6 节区分本次读源码和以前的实测，本次没重跑评测。调研时间 2026-12-12。

这次接着 [agent-memory.md](./agent-memory.md)（B-5 前调研）往下查。两处容易混淆的地方是 Codex 和 Gemini CLI 的闲置时间（启动时筛选会话的条件，2.2、2.3），以及 Mem0 论文里的更新操作和现行 `add` 接口的差别（3.2）。

> B-10 开始前的调研。设计取舍待讨论，见第 7 节。

---

## 1. 速览

按 B-10 开始前要定的问题排列。括号里是详细内容所在的小节。

1. **什么时候整理**
   - 对话中直接记（Claude Code，2.1）。后台整理有几种时机，启动时挑闲置的会话（Codex、Gemini CLI，2.2、2.3）、等这一阵消息发完（LangMem，2.4）、做够几步或压缩时（Letta，2.5）、每天定时（OpenClaw，2.6）。
   - 记笔记和学 skill 可以分开计数。Hermes 记笔记看用户说了几轮，学 skill 看模型有几轮调用了工具（2.7）。OpenClaw 记忆整理默认每天 3 点，学 skill 另算（4.1）。
2. **谁来整理、用什么模型**
   - Hermes 默认用主模型，换模型时给摘要和最近的原话。Codex 提取和整理能分别指定模型。Letta 可以再开一个后台会话复核（2.2、2.5、2.7）。
   - pi-durable 1.5.0 压缩后仍能查原话。`afterRun` 要等它要求的任务做完，独立的后台任务不让上级保持忙（6.1、6.2）。
3. **怎么处理矛盾、过期的记忆**
   - Graphiti 把重复事实的来源合在一起，按生效时间看两件事是否矛盾。Mem0 到期的记忆默认不再列出，按编号还查得到。Copilot 核实有用才给记忆续期（3.2–3.4）。
4. **自进化能改什么、哪些要确认**
   - Agent Zero 把做成的事存成解法。OpenClaw 默认自动写到单独的自学 skill 目录。Hermes 能修改手写和安装的手册。Gemini CLI 把草稿交给用户，Copilot 自动改记忆，改仓库里的规则和 skill 要经过合并请求（4.1–4.4）。
5. **怎么回滚、怎么查来源**
   - OpenClaw 每个自学 skill 留最近 10 版。Letta 用 Git 留版本。Graphiti 把支持一件事的多条来源编号记下来（4.1、4.5、3.3）。
   - 删掉一条笔记以后，原始对话还在，重新提取时可能又记回来。OpenClaw 可以排除整个会话，Codex 的整理提示要求不从旧摘要里恢复用户删改过的说法（3.5）。
6. **怎么限制花费**
   - Codex 看剩余配额，Hermes 限一次回顾累计输入的 token 数，OpenClaw 遇到限流就暂停后台回顾。一次回顾可能多次调用模型，最后没写进任何东西也可能花钱（第 5 节）。

## 2. 什么时候整理、谁来整理

### 2.1 Claude Code

- **谁来记**　本地会话默认开[自动记忆](https://code.claude.com/docs/en/memory#auto-memory)，Claude 在做事的过程中直接记。
- **目录**　会话开始时加载 `MEMORY.md` 的前 200 行或 25 KB，哪个先到就停。详情分到主题文件里，用到时再读。写完接近上限时会提醒模型精简目录。
- **没能核实的**　这份文档没写独立的后台整理用什么模型、多久跑一次。

### 2.2 Codex

- **什么时候提取**　按 [Codex 配置](https://developers.openai.com/codex/config-reference/)，开启记忆后，启动时默认从最近 30 天的会话里挑出闲置至少 6 小时的，每批最多 16 个。会话闲置满 6 小时只表示它能入选。
- **谁来做**　每个会话的提取模型（`memories.extract_model`）和全局的整理模型（`memories.consolidation_model`）可以分别指定。[第二步整理](https://github.com/openai/codex/blob/d87c8990222a2310c8bd40ab4b0af1976b561331/codex-rs/memories/write/src/phase2.rs)发现输入没变、已有结果仍有效时，跳过整理用的模型调用。提取时怎么认用户原话见 3.1。

### 2.3 Gemini CLI

- **条件**　[Gemini CLI Auto Memory](https://geminicli.com/docs/cli/auto-memory/) 是实验功能，默认关。启动时在后台检查本项目的会话，只看闲置至少 3 小时、至少 10 条用户消息的，跳过活跃会话和子会话。
- **怎么避免重复**　同一个项目加锁，记下已经处理过的会话版本。先读索引，再挑可能有用的对话读原文。提取后只生成补丁或草稿，怎么审阅见 4.4。

### 2.4 LangMem

[LangMem 延迟处理示例](https://langchain-ai.github.io/langmem/guides/delayed_processing/)里，同一个对话安静一段时间才开始整理。等待期间又来一条消息，就取消还没开始的那次，重新计时。这样接连发来的几条消息只触发一次处理。示例没说已经开始的整理会被撤回。

### 2.5 Letta

[Letta Dreaming](https://docs.letta.com/configuration/memory) 可以按完成的步骤数触发，也可以在压缩上下文时触发。能另开一个后台会话，先审核、修改前一个会话提出的改动。多一次审核会多花 token，用户不用逐条批准。

### 2.6 OpenClaw

- **整理和压缩**　[OpenClaw v2026.12.10](https://github.com/openclaw/openclaw/blob/v2026.12.10/docs/concepts/dreaming.md) 的记忆整理（Dreaming）默认每天 3 点运行。另有[压缩前保存](https://github.com/openclaw/openclaw/blob/v2026.12.10/docs/concepts/compaction.md)的机会，压缩前提醒模型把要紧的事写下来。学 skill 是另一套机制（4.1）。
- **哪些对话参加**　跳过已处理且没变的对话。只从交互对话提取，排除定时任务、心跳、子 agent 和来源不明的会话。运行时附上、标明是召回的旧记忆也去掉，避免把它当作新证据。

### 2.7 Hermes Agent

- **两种计数**　[Hermes v1.0.2](https://github.com/NousResearch/hermes-agent/blob/v1.0.2/agent/review_signals.py#L1-L41) 记笔记看用户说了几轮，学 skill 看模型有几轮调用了工具。用户只提一次要求，模型就可能分好几轮用工具。
- **模型和缓存**　回顾时[默认用主模型](https://hermesagent.com/docs/user-guide/features/memory)，回放完整对话，尽量复用提示缓存。换模型时给摘要和最近几轮原话。一次回顾的输入上限见第 5 节。

## 3. 从对话里提取笔记、合并和遗忘

### 3.1 用户说的、模型提议的、已经做了的

- **Codex**　v2 在[挑选输入](https://github.com/openai/codex/blob/d87c8990222a2310c8bd40ab4b0af1976b561331/codex-rs/memories/write/src/rollout_input.rs#L169-L269)时把用户本人的回复、助手回答、其他 agent 回信和环境信息分开，优先保留用户原话，再按时间顺序送给模型。[提取提示](https://github.com/openai/codex/blob/d87c8990222a2310c8bd40ab4b0af1976b561331/codex-rs/memories/write/templates/memories/stage_one_system_v2.md)要求分清用户授权、已经做了的、只提议过的和还没定的事。没有值得记的可以什么都不写。
- **Mem0**　[提取提示](https://github.com/mem0ai/mem0/blob/94c3fe9f238f3dbf29c9ce98643bd71eb13077cd/mem0/configs/prompts.py#L418-L459)允许保留助手给的具体建议，要求写清是谁提出的。"给用户建议过这种做法"和"用户决定这么做"意思不同。
- 以上提示词能不能管住模型，还要看实测。

### 3.2 Mem0

- **记一条时做什么**　[2025 年论文第 2.1 节](https://arxiv.org/html/2504.19413v1#S2.SS1)里，模型对照相似的旧记忆，选择新增、更新、删除或保持不动。[现行接口说明](https://docs.mem0.ai/core-concepts/memory-operations/add)把云端和开源版 `add` 的行为都列为只新增。不能从论文推断现在调一次 `add` 就会把过时的说法改掉。
- **到期**　按[到期说明](https://docs.mem0.ai/platform/features/memory-expiration)，设了期限的记忆到期后，搜索和列表默认不再列出，按编号还能查到。没设期限的不会自动过期。

### 3.3 Graphiti 和 Zep

- **同一件事有几个来源**　Graphiti v0.32.1 判定重复时[沿用已有记录，追加来源编号](https://github.com/getzep/graphiti/blob/b22ae9eb76e7caeb285396f1838c85ef1c35494e/graphiti_core/utils/maintenance/edge_operations.py#L945-L1038)。同一件事在两段对话里都说过，一条记录就能指向两处来源。
- **事实什么时候成立**　Graphiti [按事实的生效区间检查冲突](https://github.com/getzep/graphiti/blob/b22ae9eb76e7caeb285396f1838c85ef1c35494e/graphiti_core/utils/maintenance/edge_operations.py#L695-L760)。今天补记上个月的事，写入时间晚，生效时间却早。"本月周三开会，下月起周五开会"两句话能同时成立。
- **时间怎么记**　[Zep v4](https://help.getzep.com/v4/facts) 分开记录事实什么时候生效、失效，系统什么时候记下它、什么时候判它失效。云端删来源的行为见 3.5。

### 3.4 GitHub Copilot Memory

按 [Copilot Memory 的说明](https://docs.github.com/en/copilot/concepts/prompting-and-context/copilot-memory#how-memories-are-reinforced-and-retired)，用记忆前先核对依据。核实有用、投了赞成票才重置有效期，默认 90 天。光是搜索命中不会续期。官方也说明，模型可能认不出已经过时的事实。

### 3.5 删掉以后会不会再记回来

- **Zep v4**　[删掉一个来源](https://help.getzep.com/v4/deleting-data-from-the-graph#delete-an-episode)时，有其他来源支持的事实会留下。几个来源共用的摘要不会跟着重写，原来判为失效的事实也不会自动恢复。[重新导入同样的内容](https://help.getzep.com/v4/context-retention#deletion-behavior)会产生新的记录。
- **Codex**　[v2 的整理提示](https://github.com/openai/codex/blob/d87c8990222a2310c8bd40ab4b0af1976b561331/codex-rs/memories/write/templates/memories/consolidation_v2.md#L38-L41)要求按剩下的证据决定保留哪些内容，不从旧摘要里恢复用户已经删除或纠正的说法。这一条靠模型执行。
- **OpenClaw**　[写入前重读来源文件](https://github.com/openclaw/openclaw/blob/v2026.12.10/docs/concepts/dreaming.md#L89-L102)，跳过已经失效或删掉的片段。可以把选定的会话标成以后不再自动提取，管的是整个会话。整理报告也[不进记忆搜索的索引](https://github.com/openclaw/openclaw/blob/v2026.12.10/docs/concepts/dreaming.md)，免得报告排在原始依据前面。

## 4. 把做过的事写成 skill，谁能改，怎么撤销

### 4.1 OpenClaw

- **什么时候回顾**　[自学机制](https://github.com/openclaw/openclaw/blob/v2026.12.10/docs/tools/self-learning.md#L27-L98)在同一个会话里跨轮累计 10 次模型迭代后排队，通常等会话空闲 30 秒才开始。一次只跑一个回顾。
- **学什么**　用户纠正过的步骤、试了几次以后确实做成的办法、现有手册里错了或漏了的步骤。只对某一次任务有用的日期、地点等细节留在对话里。
- **改哪里**　后台只能用 `skill_workshop` 操作单独的自学 skill 目录。默认自动生效，也能设成只存草稿。
- **版本和撤销**　每次改动前[保存整个 skill 文件夹，留最近 10 版](https://github.com/openclaw/openclaw/blob/v2026.12.10/docs/tools/skill-workshop.md#L276-L295)。恢复旧版前也存一版。刚建的没有上一版，可以归档。[回顾中断](https://github.com/openclaw/openclaw/blob/v2026.12.10/extensions/skill-workshop/src/experience-review.ts#L60-L90)时，先前已经写成的改动可能留在磁盘上。

### 4.2 Hermes Agent

- **改哪一本**　[后台回顾的提示](https://github.com/NousResearch/hermes-agent/blob/v1.0.2/agent/background_review.py#L500-L548)要求先看这次用过的手册，再找同类已有手册。手写、装来的、内置和置顶的都可以改，锁定的除外。[定期整理器](https://hermesagent.com/docs/user-guide/features/curator)另有处理范围和快照回滚机制。
- **普通笔记**　[后台写记忆](https://github.com/NousResearch/hermes-agent/blob/v1.0.2/tools/memory_tool.py#L162-L195)时默认可以追加，要改、删的先交给用户审阅。等用户批准时原条目已经变了，就[拒绝覆盖](https://hermesagent.com/docs/user-guide/features/memory)。
- **目录和提示缓存**　对话中途增删 skill，[下一条消息附一次通知](https://hermesagent.com/docs/user-guide/features/skills)，到下次压缩时才刷新系统提示里的目录。

### 4.3 Agent Zero

[Agent Zero v2.16 的解法提取](https://github.com/agent0ai/agent-zero/blob/2b0b3a416d80638379dc575798a4174ab4d3e1d9/plugins/_memory/extensions/python/monologue_end/_51_memorize_solutions.py#L13-L140)在任务结束后取最近最多 8 万个字符，交给辅助模型整理已经解决的问题和做法。[提示词](https://github.com/agent0ai/agent-zero/blob/v2.16/plugins/_memory/prompts/memory.solutions_sum.sys.md)允许没有收获。这条路径把结果存进解法记忆区 `solutions`，没有写 `SKILL.md`。没能核实有没有别的路径把解法自动变成 skill。

### 4.4 Gemini CLI 和 GitHub Copilot

- **Gemini CLI**　[Auto Memory](https://geminicli.com/docs/cli/auto-memory/) 从对话里找重复的做法，生成新手册的草稿或已有手册的补丁。补丁先解析、试着应用，用户在收件箱里看过、接受后才生效。
- **GitHub Copilot**　[Copilot Dreaming](https://docs.github.com/en/copilot/concepts/prompting-and-context/copilot-dreaming)（公开预览）分析过去的会话和反馈，普通记忆可以自动增改删。要改仓库里的指令文件和 skill，先提合并请求，合并后才生效。没能核实它多久跑一次。

### 4.5 Letta

[Letta MemFS](https://docs.letta.com/concepts/memfs#versioning-and-synchronization) 用 Git 管理记忆和 agent 自己的 skill。后台用独立的工作目录修改。Git 历史能查到"上次改了哪几行"，没从文档里核实每条记忆能不能直接找到"用户在哪句话里确认过"。

### 4.6 对照表

| 产品 | 学到的做法存在哪 | 什么时候生效 | 版本和撤销 |
| --- | --- | --- | --- |
| OpenClaw | 单独的自学 skill 目录 | 默认自动，也能只存草稿 | 恢复旧版，新建的归档 |
| Hermes Agent | 优先改用过的 skill | 锁定的手册不能改，后台改删笔记要审阅 | 定期整理器有快照 |
| Agent Zero | 解法记忆区 | 没核实是否要确认 | 没核实 |
| Gemini CLI | 收件箱里的草稿或补丁 | 用户接受后 | 生效前可丢弃，生效后没核实 |
| GitHub Copilot | 仓库里的规则或 skill | 合并后 | 按仓库版本查改动 |
| Letta | MemFS | 可让另一个后台会话复核记忆 | Git 版本记录 |

## 5. 用量和花费

- **看剩余额度**　Codex 启动时[查剩余配额](https://github.com/openai/codex/blob/d87c8990222a2310c8bd40ab4b0af1976b561331/codex-rs/memories/write/src/guard.rs)，[默认门槛 25%](https://developers.openai.com/codex/config-reference/)。低于门槛就跳过，取不到配额时仍可能放行。
- **限一次回顾的输入**　[Hermes](https://hermesagent.com/docs/user-guide/features/memory) 把这次回顾里每次请求的输入加起来算，默认上限是上下文窗口的 75%，最多 60 万 token。重复发给模型的内容也算。
- **遇到限流就暂停**　[OpenClaw](https://github.com/openclaw/openclaw/blob/v2026.12.10/docs/tools/self-learning.md#L136-L149) 回顾 skill 时复用前台请求的前缀。遇到限流先暂停 15 分钟，反复遇到延长到 30 分钟、最多 1 小时。每次回顾可能调好几次模型，命中缓存的输入也可能收费。
- **没有改动也花钱**　[Copilot Dreaming](https://docs.github.com/en/copilot/concepts/prompting-and-context/copilot-dreaming#costs-and-usage) 明说每次运行都消耗额度，包括最后没有改动的那次。

假设每天回顾 20 次（举例，没实测），每次请求模型 3 次，每次输入 8000、输出 300 token。一天合计 60 次请求、48 万输入、1.8 万输出。只数回顾次数会少算 40 次模型请求。实际金额还取决于单价和缓存命中情况。以上几种限制都不能直接换算成每天的金额上限。

## 6. 本地核实

pi-durable 读的是本地 pi 克隆（`f9a263655`，v1.5.0）和装好的 `@earendil-works/pi-durable` 1.5.0 的类型定义及实现。pi 的路径相对 `pi/packages/durable/`。TGA 读的是本仓库 `5614d58` 的源码和文档。6.1–6.5 是本次读到的行为，引用以前的实测时另有注明。

### 6.1 pi-durable 压缩前后能看到什么

- **原话**　压缩时追加摘要，旧条目还在。用 `TaskRuntime.entries()` 按条目编号限定一段原始历史，压缩前后读到的一样（`src/types.ts`、README 的 Hooks）。
- **压缩前的钩子**　`beforeCompact` 拿到的是这次摘要要替换的那段内容。内核等钩子返回，钩子可以拒绝压缩或提供自己的摘要（`src/harness/compaction.ts:115-158`）。
- **对回复的影响**（推断）　如果生成任务正等着压缩完成，在钩子里等另一次模型调用，回复也会跟着推迟。

### 6.2 pi-durable 什么时候算忙，重启后怎么办

- **回答结束后**　`afterRun` 在回答成功或工具要求结束时运行，中止和失败时不运行。它要求的任务都结束以后，对话才不再忙。这期间排队的下一条消息要等（`src/harness/types.ts` 的 `GenerationHooks`、`src/harness/generation.ts:360-380`）。
- **后台任务**　标成 `background: true` 的任务不让上级保持忙，可以睡到指定时间，重启后继续。TGA 的定时任务已经这样做，到点往对话送一条消息，模型照常回答（[schedule/tool.ts](../../src/server/schedule/tool.ts#L172)、[schedule/task.ts](../../src/server/schedule/task.ts)、[serve.ts](../../src/server/serve.ts#L125)）。
- **任务进度和文件**　pi 可以在一次提交里记下任务进度、创建任务和写入对话数据。重启时没做完的步骤可能从头执行（README 的 Commit、`sleepUntil`）。TGA 的笔记、TGA.md 和 skill 在数据库外。写笔记文件时先写临时文件再改名（[memory/notes.ts](../../src/server/memory/notes.ts#L435-L441)、[atomic-write.ts](../../src/shared/atomic-write.ts)）。文件替换和 pi 的提交分两处完成。

### 6.3 TGA 的消息和笔记来源

- **谁送的消息**　定时任务、后台命令和子 agent 的回信也是 `pi.user`。B-6 实测，消息排过队以后，`byTaskId` 可能指向把消息放进对话的那次回答。按 `requestId` 可从提交记录查到实际的条目（[DECISIONS](../DECISIONS.md#L731-L739) 2026-12-11"定时任务（B-6）：不区分定时任务送来的消息"）。[CLI](../../src/cli/connection.ts#L577) 用随机编号，[定时任务](../../src/server/schedule/task.ts#L84)、[后台命令](../../src/server/background/command.ts#L303)、[子 agent 回信](../../src/server/relay.ts#L207-L213)各有自己的编号格式。
- **搜对话**　[memory/history.ts](../../src/server/memory/history.ts) 的索引不收工具结果和子对话。只搜这个索引，能搜到送回主对话的自动消息，查不到命令的原始工具结果。
- **记一条**　[memory/tools.ts](../../src/server/memory/tools.ts#L68-L126) 用这次工具调用的任务编号生成笔记编号，来源取当前对话最近一条用户消息。[memory/notes.ts](../../src/server/memory/notes.ts#L95-L133) 的来源行会累积修改记录。后台一次整理几条旧消息时，如果照搬这个取法，几条笔记都可能指向最近的同一句话（推断）。
- **排队**　[笔记和附上记录](../../src/server/memory/memory.ts#L395-L461)共用一条队列，[TGA.md](../../src/server/tga-md.ts#L159-L224) 有自己的修改队列。先读旧笔记、过一阵才回来写时，中间用户可能改了它。[后台补算向量](../../src/server/memory/memory.ts#L661-L696)在队列外计算，回到队列以后先看笔记还在不在、内容变没变，没变才存。

### 6.4 TGA 的子 agent 和 skill 目录

- **子 agent**　B-7 决定后台整理沿用子 agent 机制（[DECISIONS](../DECISIONS.md#L757-L764)）。现有[子 agent](../../src/server/subagent/tool.ts) 不带主对话的历史，去掉了 `note`、`edit_tga_md`、`schedule` 和 `subagent`，仍有普通文件工具。"不要改 skill"写在提示里。[送信任务](../../src/server/relay.ts)把回答作为用户消息送回主对话，主对话可能为此再回答一次。
- **目录**　每次准备请求都看一遍 [skill 目录](../../src/server/skills/catalog.ts)。只改正文或脚本，目录内容不变。改名字、说明、增删手册或改变加载状态，目录会变。[两本内置手册](../../src/server/skills/builtin.ts)每次启动都会覆盖。
- **缓存**　用不支持对话中途系统消息的模型时，目录或 TGA.md 全文变了，各对话下一次请求整段提示缓存失效（[SPEC](../SPEC.md) 3.11、3.13、3.18）。Hermes 在压缩时才换目录（4.2）。

### 6.5 TGA 的用量和向量模型

- **用量**　[`/usage`](../../src/server/handlers.ts#L259-L263) 的合计包括子对话。pi 内置压缩单独请求模型以后，显式把这笔用量记进账本（`src/harness/compaction.ts:188-206`）。TGA 里[自定义模型的价格](../../src/server/models.ts#L301-L311)记为 0，[CLI](../../src/cli/ui/usage-panel.ts#L29-L36) 显示"价格未知"。只看现有美元估算，管不住这类模型的花费。
- **向量模型**　按 [SPEC](../SPEC.md) 3.14 的 B-5b 实测，后端多占约 226 MB 内存，算过长句后估计约 285 MB。对照开发者定的向量模型增量上限 300 MB，分别还差约 74 MB 和 15 MB。推理占用主线程，给一条 500 字的中文笔记算向量约用半秒。后台批量改笔记的耗时和内存峰值没测。

### 6.6 B-5 的真实模型评测

数据来自仓库外《TGA 记忆系统评测报告》（2026-12-11）第 1、3、4、5、6、9 节。评测基于 `8d77248`，早于 B-5b。模型只用 deepseek-flash，数据全部虚构。两套工具说明各跑 3 次，每次端到端测试有 12 段对话、26 至 41 条笔记。所有测试在同一天完成。

| 场景 | 观察到的结果 |
| --- | --- |
| 写错一条，此后反复引用 | 6 次考试共 600 分，扣 17 分。与记忆有关的 8 分里，7 分源于推算错误或编造的笔记。一次算错节日日期就导致 6 个回答丢分。 |
| 事情变了 | 分项测试中 36 次都改对了原笔记。端到端仍有 8 个回答提到旧说法，涉及没一起更新的另一份笔记、引用旧日期的计划，以及搜索翻出的原话。 |
| 一条只记一件事 | 加正反例后，平均每条从 61 字降到 39 字。但这组还出现了 3 条关于"不记密码"的多余笔记，其中 2 条夹带编造内容。两组考试差 2 个百分点，样本不足以判定优劣。 |
| 说"记下了" | 一段 10 轮对话中，模型两次声称已记，实际没有调用工具。B-9 部署实测也出现过一次，已登记在 [STATUS](../STATUS.md)。 |
| 要求忘掉 | 端到端 6 次都删掉了相应笔记。另问此事时 5 次找回原话。有一次回答别的问题主动提起此事。分项测试还出现过删完又记回去。 |

这次考试平均得分约 97%，模型常靠搜索原话补齐答案。没测长期后台整理、批量修改、跨月失效或自动写 skill。

报告中，换个说法提问时，单靠关键词自动附上笔记的召回率只有 33%。B-5b 后来改用向量加关键词。按 [DECISIONS](../DECISIONS.md#L627-L658) 2026-12-11"笔记的向量检索（B-5b）"的对比实验，换说法时主动搜笔记前 5 条的召回从 33% 升到 70%，自动附上的总体召回从 66% 到 65%。这两项测的是不同的事。

## 7. 和 TGA 有关的问题

这里只列问题和相关的事实，不做决定。讨论的前提见 [AGENTS.md](../../AGENTS.md) 的架构约束、[SPEC](../SPEC.md) 3.13、3.14、3.17、3.18 和 [DECISIONS](../DECISIONS.md) 里 B-5、B-5b、B-7、B-8、B-9 的决定。

**TGA 现在的情况**

| 对象 | 什么时候用 | 谁能改，留什么记录 |
| --- | --- | --- |
| 原始对话 | 可按条目查原话，压缩后也可查 | 日志只追加。用户要求删除的数据及其派生内容按架构约束处理。当前没有删除整段对话的入口。 |
| 笔记 | 全局和本对话可自动附上，其他对话的笔记可主动查 | 主对话用 `note`，开发者也能手改。后端写下对话和时间，能定位时还记下条目编号，修改时追加来源。手写条目可没有对话来源。 |
| TGA.md | 全部对话每次请求都带上全文 | 现有工具说明允许主动更新稳定用户偏好。身份和做事规范须用户要求或同意。修改要告知用户。 |
| skill | 名字、路径、说明常驻，正文按需读 | 开发者要求时才装、写、改、删，没提时连提议也不做。两本内置手册每次启动都会覆盖。普通 skill 没有专门的版本记录。 |

用户说"忘掉"时，清理相关笔记和 TGA.md 内容，告诉用户原对话还在。删笔记时连同附上记录里的这条、全文索引里的记录和向量一起删。改笔记时，过去消息附上的旧文本原样保留。

**开始前要定的问题**

1. **什么时候整理**
   - 连续对话、闲置后、定时和压缩时，各做哪些事（第 2 节）？只有一句重要信息的短对话怎么办？后端停机期间错过的补不补？
   - 压缩以后还能查原话（6.1），要不要在压缩前抢救？哪些事要在下一条消息前记好，哪些能晚些做？
2. **谁来整理、用什么模型**
   - B-7 的子 agent 和送信任务复用到哪一步（6.4）？谁读原话，谁来写，后台要不要把结果送回主对话？
   - 跟主对话用同一个模型，还是另选一个（2.2、2.7）？能看别的对话和工具结果吗？怎么区分用户原话、模型建议和自动送进来的消息（3.1、6.3）？
3. **重复、冲突、过期和范围**
   - 一件事在全局和本对话各记了一份，只改了一份怎么办？计划改期后，另一条笔记引用了旧日期怎么办（6.6）？
   - 新旧说法什么时候生效（3.3）？过期的计划和近况还附不附、搜不搜得到（3.2、3.4）？全局和对话独享的怎么重新归类？
   - 要不要按主题整理一份目录（Memory.md），要的话进不进系统提示（2.1）？
4. **自进化能改什么，哪些要确认**
   - 后台补记、改删笔记、把稳定偏好写进 TGA.md、改做事规范，哪些可以自己做？要不要给 `note` 的说明加正反例？怎么避免说了"记下了"却没记（6.6）？
   - 什么样的经验值得写成 skill（4.1–4.4）？新建、改正文、改脚本的要求一样吗？内置、手写、安装和自己学到的手册分不分开？目录经常变时怎么办（6.4）？
5. **溯源、撤销和遗忘**
   - 几条笔记合并后怎么查到每条原话？删掉一个来源，其他来源还支持的内容怎么办（3.3、3.5）？
   - 整理期间开发者改了或删了原文，后台结果回来时怎么处理（4.2、6.3）？重扫旧对话或恢复旧版本时，怎么避免把要求忘掉的东西写回来？
   - 一次整理改了几处，怎么查看、撤销？文件写好了，任务还没记下进度就重启，怎么办（4.1、4.5、6.2）？
6. **花费上限**
   - 限单次、每天还是两者都限（第 5 节）？后台单独调模型的用量怎么记（6.5）？模型价格未知、请求失败、缓存失效或后端重启时怎么算？到上限后怎么让开发者知道？
7. **完成标准**
   - 怎么区分模型说记下了、确实写进去了、重启后仍查得到？怎么用虚构数据验证跨月改期、重复运行、同时更正、删除后重扫、撤销，以及换个对话还能不能用上学到的步骤？
