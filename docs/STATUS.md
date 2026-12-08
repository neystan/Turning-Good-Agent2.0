# 项目状态

最后更新：2026-12-08。本文只记当前进度、待办和等待决定的问题；已经定下的事见 [DECISIONS.md](./DECISIONS.md)。

## 当前阶段

阶段 A 的六个小阶段 A-1（最小闭环）、A-2（多对话）、A-3（模型管理）、A-4（本地工具）、A-5（网页工具）和 A-6（TGA.md）都已完成（A-1、A-2 在 2026-12-06，A-3、A-4 在 2026-12-07，A-5、A-6 在 2026-12-08）。
- 当前行为见 [SPEC.md](./SPEC.md)，代码怎么组织见 [ARCHITECTURE.md](./ARCHITECTURE.md)。
- 阶段文档已归档到 [phases/done/phase-a-1.md](./phases/done/phase-a-1.md)、[phases/done/phase-a-2.md](./phases/done/phase-a-2.md)、[phases/done/phase-a-3.md](./phases/done/phase-a-3.md)、[phases/done/phase-a-4.md](./phases/done/phase-a-4.md)、[phases/done/phase-a-5.md](./phases/done/phase-a-5.md) 和 [phases/done/phase-a-6.md](./phases/done/phase-a-6.md)。
- 整体审查报告：A-1 见 [reviews/2026-12-06.md](./reviews/2026-12-06.md)，A-2 见 [reviews/2026-12-06-a-2.md](./reviews/2026-12-06-a-2.md)，A-3 见 [reviews/2026-12-07-a-3.md](./reviews/2026-12-07-a-3.md)，A-4 见 [reviews/2026-12-07-a-4.md](./reviews/2026-12-07-a-4.md)，A-5 见 [reviews/2026-12-08-a-5.md](./reviews/2026-12-08-a-5.md)，A-6 见 [reviews/2026-12-08-a-6.md](./reviews/2026-12-08-a-6.md)。

下一步：先修 A-6 审查发现的三个问题（见待办），再开始阶段 B，先和开发者把它拆成小阶段。产品方向、分阶段范围和云端架构已定（见 DECISIONS.md 2026-12-03 至 2026-12-05）。

## 等待开发者决定

1. 阶段 C 前：Router 怎么把 worker 的结果告诉用户，怎么了解用户直接在 worker 里的对话。还要先验证：Router 的消息并入用户正在进行的 run 时，这条消息怎么结束。
2. 上云前：服务器放在国内还是海外。
3. 上云时：执行环境隔离。目前模型可以通过 bash 和读文件工具读到 models.json 里的密钥和 tga.db；A-5 以后，网页内容进入上下文，可能诱导模型去做这些事（提示注入）。阶段 A 只在开发者自己的电脑上运行，暂时接受，上云时一并解决。
4. 阶段 B：记忆分层的具体设计。
5. 阶段 B 前：用户要求删除数据时怎么删。架构约束要求删除时连同派生内容一起删除，但 pi-durable 1.5.0 的 README 和规范里没有删除对话或条目的接口。阶段 B 开始有从原始日志派生的记忆，删除的做法要和派生的设计一起定。
6. 上云前：tga.db 和工作文件夹（`server/workspace/`）怎么备份。
7. 上云时：网页全文文件放在哪里。阶段 A 先放在对话工作文件夹的 `web/` 里（DECISIONS 2026-12-08）；执行环境换成云电脑以后，模型只读得到执行环境里的文件，要一并重定。

## 参考资料

此前的调研初稿保留在 `docs/research/`，可作为重新讨论的参考：

- [agent-harness-survey.md](./research/agent-harness-survey.md)：dsh、Pi、Hermes 等知名 agent harness。
- [super-agent.md](./research/super-agent.md)：DeepSeek Super-agent 的设计文章与原型。
- [pi-durable.md](./research/pi-durable.md)：pi-durable 1.5.0。
- [claude-projects-always-on.md](./research/claude-projects-always-on.md)：Claude 2026 年下半年的 Projects 改版与《Building always-on agents》。
- [web-search-fetch.md](./research/web-search-fetch.md)：免费的网页搜索与网页抓取方案。
- [cloud-architecture.md](./research/cloud-architecture.md)：Router 与 worker 上云后的部署、通信和传输层。

这些文档里引用的旧决策和 STATUS 编号（如"DECISIONS 2026-10-31""STATUS 待决 5"）已经失效，原文见 git 历史。

## 待办

阶段 A 的六个小阶段都已完成。

1. 阶段 B 的拆分：范围见 DECISIONS 2026-12-03"分阶段实现"。和阶段 A 一样，先和开发者拆成小阶段，每个小阶段完成后都能端到端运行；每个小阶段开始前，先讨论完它的待定问题（包括完成标准），再写阶段文档（`docs/phases/phase-b-N.md`）。

A-6 整体审查（[报告](./reviews/2026-12-08-a-6.md)）发现的三个问题，现在就修，修完再开始阶段 B：

- 第 1 条：TGA.md 严格按 UTF-8 解码，不是合法的 UTF-8 时当作读不了：片段沿用已显示的内容，edit_tga_md 出错、不写回。
- 第 2 条：Windows 上改名替换遇到 EPERM、EACCES、EBUSY 时稍等再试，TGA.md 和 models.json 的写入都用。
- 第 3 条：源码和测试里的 BOM 字符改成转义写法，另加一条测试按字节检查。

A-2 整体审查（[报告](./reviews/2026-12-06-a-2.md)）发现、留到以后处理的问题（第 1 条已在 A-5 第 1 步处理，第 3 条已补上测试）：

- 第 2 条：写回 config.json 时先读出当前文件、只换掉当前对话，写到临时文件再替换原文件。上云前处理。

A-4 整体审查（[报告](./reviews/2026-12-07-a-4.md)）记下、留到以后处理的问题：

- 双向文字控制符（比如 U+202E）：CLI 显示工具的参数和输出时没有去掉，有的终端会按它重排文字，显示的命令可能和实际执行的不同。现在执行命令不需要确认，没有影响。阶段 B 做敏感操作确认时，开发者要看着命令决定批不批，到时一并处理。

A-5 讨论定下、留到以后处理的问题：

- 阶段 B 做敏感操作确认时，要覆盖网页内容引发的操作。A-5 只在网页工具的结果开头加了一段提示，它不是防线（DECISIONS 2026-12-08）。

A-6 讨论定下、留到以后处理的问题：

- 阶段 B 做敏感操作确认时，要覆盖 TGA.md 的写入：网页内容可能诱导模型往里写指令，之后所有对话都带着它（DECISIONS 2026-12-08）。
- 阶段 B 设计记忆溯源和删除时，细化 TGA.md 每条内容的来源；现在手工编辑不记来源。
- 阶段 B 做子 agent 时，定子 agent 的对话带不带 TGA.md。
- 上云时：TGA.md 在服务器上，开发者在本机打不开，要定怎么看和改。

A-5 实施中发现、留到以后处理的问题：

- web_fetch 的正文提取（linkedom、Readability、Turndown）在后端进程里同步执行，这期间所有对话都停住，时间主要花在 Readability 上。实测：181 KB 到 440 KB 的真实网页约 0.1 到 0.25 秒，3 MB 的维基百科长条目约 1.7 秒。阶段 A 只有开发者一个人用，暂时接受。多个 worker 同时工作（阶段 C）之前要定：放到 worker 线程里执行，还是限制交给 Readability 的网页大小。
