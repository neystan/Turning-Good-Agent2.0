# 项目状态

最后更新：2026-12-08。本文只记当前进度、待办和等待决定的问题；已经定下的事见 [DECISIONS.md](./DECISIONS.md)。

## 当前阶段

阶段 A 的六个小阶段 A-1（最小闭环）、A-2（多对话）、A-3（模型管理）、A-4（本地工具）、A-5（网页工具）和 A-6（TGA.md）都已完成（A-1、A-2 在 2026-12-06，A-3、A-4 在 2026-12-07，A-5、A-6 在 2026-12-08）。
- 当前行为见 [SPEC.md](./SPEC.md)，代码怎么组织见 [ARCHITECTURE.md](./ARCHITECTURE.md)。
- 阶段文档已归档到 [phases/done/phase-a-1.md](./phases/done/phase-a-1.md)、[phases/done/phase-a-2.md](./phases/done/phase-a-2.md)、[phases/done/phase-a-3.md](./phases/done/phase-a-3.md)、[phases/done/phase-a-4.md](./phases/done/phase-a-4.md)、[phases/done/phase-a-5.md](./phases/done/phase-a-5.md) 和 [phases/done/phase-a-6.md](./phases/done/phase-a-6.md)。
- 整体审查报告：A-1 见 [reviews/2026-12-06.md](./reviews/2026-12-06.md)，A-2 见 [reviews/2026-12-06-a-2.md](./reviews/2026-12-06-a-2.md)，A-3 见 [reviews/2026-12-07-a-3.md](./reviews/2026-12-07-a-3.md)，A-4 见 [reviews/2026-12-07-a-4.md](./reviews/2026-12-07-a-4.md)，A-5 见 [reviews/2026-12-08-a-5.md](./reviews/2026-12-08-a-5.md)，A-6 见 [reviews/2026-12-08-a-6.md](./reviews/2026-12-08-a-6.md)；阶段 A 全仓审阅见 [reviews/2026-12-08-phase-a.md](./reviews/2026-12-08-phase-a.md)。

A-6 整体审查发现的三个问题都已修好。阶段 A 全仓审阅已复核，要在阶段 B 之前修的一批算阶段 A 的收尾修复（见待办第 1 条）；web_fetch 的正文提取已改到单独的线程里执行（DECISIONS 2026-12-08）。收尾修复做完以后开始阶段 B：先和开发者把它拆成小阶段。产品方向、分阶段范围和云端架构已定（见 DECISIONS.md 2026-12-03 至 2026-12-05）。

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

1. 阶段 A 的收尾修复：[阶段 A 全仓审阅](./reviews/2026-12-08-phase-a.md)里要在阶段 B 之前修的问题，算阶段 A 的收尾，不写阶段文档（DECISIONS 2026-12-08"阶段 A 全仓审阅的处理"）。按下面的顺序做，每项一个提交，"第 N 项"是审阅报告里的编号。第 1 个提交是这份待办和审阅报告的补充；做完的提交从下面去掉，已完成第 1 至 11 个。

   12. 审阅报告"文档和实际不符"一节里写"文档"的各处，以及第 21、22 项：改规格和架构说明。

   全部做完以后，对这批新测试做一次故意改错的检查，包括正文提取改到线程时新增的 `web-fetch-thread.test.ts`。
2. 阶段 B 的拆分：范围见 DECISIONS 2026-12-03"分阶段实现"。和阶段 A 一样，先和开发者拆成小阶段，每个小阶段完成后都能端到端运行；每个小阶段开始前，先讨论完它的待定问题（包括完成标准），再写阶段文档（`docs/phases/phase-b-N.md`）。

[阶段 A 全仓审阅](./reviews/2026-12-08-phase-a.md)留到以后处理的问题，"第 N 项"是报告里的编号：

- 上云前在 Linux 上把测试完整跑一遍时（DECISIONS 2026-12-05），一起验证这几项推测，成立再定修法：第 9 项（模型碰一下 server.lock，单实例锁就失效）、第 10 项（网速慢时大的初始视图让心跳超时、反复重连）、第 11 项（从 /proc 读到后端的环境变量）。
- 上云时一起改：第 12 项（连不上不说原因；中间设备回的 401/403 被当成令牌被拒）、第 20 项（Exa 连接的第二步没有超时）、第 26 项（关闭等待不包括 HTTP 服务的关闭）、第 28 项（后台报告的日志缺字段）。
- 做执行环境隔离时一起设计（待决 3）：第 8 项（片段 environment 和工作文件夹只认后端主机）。第 11 项也随隔离解决。
- 定备份方案时一起定（待决 6）：第 15 项（换回较早的 `server/` 副本后，开着的 CLI 不知道）。
- 阶段 B 做敏感操作确认时一起做：第 13 项的其余部分（状态栏区分一直留着的提示和一次性的提示）、第 14 项（去控制序列去得太多，能藏住一段命令）、第 17 项（截断后的网页全文经 read 进入上下文时没有外部内容提示）。
- 阶段 B 期间：第 16 项（run 失败结束后，排队的消息留在收件箱）。
- 改到对应代码时补测试：第 30 项。

A-2 整体审查（[报告](./reviews/2026-12-06-a-2.md)）发现、留到以后处理的问题（第 1 条已在 A-5 第 1 步处理；第 3 条的两条规则已补上测试，同条顺带提到的几条提示仍没有测试，并入阶段 A 全仓审阅第 30 项）：

- 第 2 条：写回 config.json 时先读出当前文件、只换掉当前对话，写到临时文件再替换原文件；退出时也要等正在写的 config.json 写完，现在关掉连接就直接退出进程。上云前处理。

A-4 整体审查（[报告](./reviews/2026-12-07-a-4.md)）记下、留到以后处理的问题：

- 双向文字控制符（比如 U+202E）：CLI 显示工具的参数和输出时没有去掉，有的终端会按它重排文字，显示的命令可能和实际执行的不同。现在执行命令不需要确认，没有影响。阶段 B 做敏感操作确认时，开发者要看着命令决定批不批，到时一并处理。

A-5 讨论定下、留到以后处理的问题：

- 阶段 B 做敏感操作确认时，要覆盖网页内容引发的操作。A-5 只在网页工具的结果开头加了一段提示，它不是防线（DECISIONS 2026-12-08）。

A-6 讨论定下、留到以后处理的问题：

- 阶段 B 做敏感操作确认时，要覆盖 TGA.md 的写入：网页内容可能诱导模型往里写指令，之后所有对话都带着它（DECISIONS 2026-12-08）。
- 阶段 B 设计记忆溯源和删除时，细化 TGA.md 每条内容的来源；现在手工编辑不记来源。
- 阶段 B 做子 agent 时，定子 agent 的对话带不带 TGA.md。
- 上云时：TGA.md 在服务器上，开发者在本机打不开，要定怎么看和改。
