# 项目状态

最后更新：2026-12-09。本文只记当前进度、待办和等待决定的问题；已经定下的事见 [DECISIONS.md](./DECISIONS.md)。

## 当前阶段

阶段 B：已拆成十个小阶段（见待办，顺序和理由见 DECISIONS 2026-12-09）。正在进行 B-1（上云），阶段文档见 [phases/phase-b-1.md](./phases/phase-b-1.md)。第 1 步（Linux 基线）已完成：WSL2（Ubuntu 24.04）和 GitHub Actions 上 check、lint、test 都通过（428 个通过，1 个只在 Windows 上跑的跳过），第 9、11 项核实属实（见 B-2 的顺带）。下一步是第 2 步（部署）。

阶段 A 的六个小阶段 A-1（最小闭环）、A-2（多对话）、A-3（模型管理）、A-4（本地工具）、A-5（网页工具）和 A-6（TGA.md）都已完成（A-1、A-2 在 2026-12-06，A-3、A-4 在 2026-12-07，A-5、A-6 在 2026-12-08），收尾修复和最后的改错检查也已做完。
- 当前行为见 [SPEC.md](./SPEC.md)，代码怎么组织见 [ARCHITECTURE.md](./ARCHITECTURE.md)。
- 阶段文档已归档到 [phases/done/phase-a-1.md](./phases/done/phase-a-1.md)、[phases/done/phase-a-2.md](./phases/done/phase-a-2.md)、[phases/done/phase-a-3.md](./phases/done/phase-a-3.md)、[phases/done/phase-a-4.md](./phases/done/phase-a-4.md)、[phases/done/phase-a-5.md](./phases/done/phase-a-5.md) 和 [phases/done/phase-a-6.md](./phases/done/phase-a-6.md)。
- 整体审查报告：A-1 见 [reviews/2026-12-06-a-1.md](./reviews/2026-12-06-a-1.md)，A-2 见 [reviews/2026-12-06-a-2.md](./reviews/2026-12-06-a-2.md)，A-3 见 [reviews/2026-12-07-a-3.md](./reviews/2026-12-07-a-3.md)，A-4 见 [reviews/2026-12-07-a-4.md](./reviews/2026-12-07-a-4.md)，A-5 见 [reviews/2026-12-08-a-5.md](./reviews/2026-12-08-a-5.md)，A-6 见 [reviews/2026-12-08-a-6.md](./reviews/2026-12-08-a-6.md)；阶段 A 全仓审阅见 [reviews/2026-12-08-phase-a.md](./reviews/2026-12-08-phase-a.md)。

产品方向、分阶段范围和云端架构已定（见 DECISIONS.md 2026-12-03 至 2026-12-05）。

## 等待开发者决定

1. 阶段 C 前：Router 怎么把 worker 的结果告诉用户，怎么了解用户直接在 worker 里的对话。还要先验证：Router 的消息并入用户正在进行的 run 时，这条消息怎么结束。
2. B-2 前：执行环境隔离。目前模型可以通过 bash 和读文件工具读到 models.json 里的密钥和 tga.db；A-5 以后，网页内容进入上下文，可能诱导模型去做这些事（提示注入）。阶段 A 在开发者自己的电脑上运行，接受这个风险；B-1 上云以后、B-2 做完以前，服务器上同样接受（DECISIONS 2026-12-09）。
3. B-4 前：记忆分层的具体设计。
4. B-4 前：用户要求删除数据时怎么删。架构约束要求删除时连同派生内容一起删除，但 pi-durable 1.5.0 的 README 和规范里没有删除对话或条目的接口。B-4 开始有从原始日志派生的记忆，删除的做法要和派生的设计一起定。备份里的副本到期自然删除，最多留 7 天（DECISIONS 2026-12-09"上云（B-1）"）。
5. B-2 前：网页全文文件放在哪里。阶段 A 先放在对话工作文件夹的 `web/` 里（DECISIONS 2026-12-08）；执行环境换成云电脑以后，模型只读得到执行环境里的文件，要一并重定。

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

阶段 B 拆成以下小阶段，按顺序进行。每个小阶段开始前，先和开发者讨论完它的待定问题（包括完成标准），再写阶段文档（`docs/phases/phase-b-N.md`）。"顺带"是以前登记、到这一步一起处理的问题；"全仓审阅第 N 项"是[阶段 A 全仓审阅](./reviews/2026-12-08-phase-a.md)里的编号。

1. **B-1 上云**：后端在阿里云的 Ubuntu 服务器上由 systemd 常驻，CLI 从开发者的电脑经 SSH 隧道连上去，阶段 A 的功能照常能用，每天加密备份到 GitHub 私有仓库；测试在 Linux 上也全部通过，顺带处理全仓审阅第 9 至 12、15、20、26、28 项和 A-2 整体审查第 2 条。阶段文档：[phases/phase-b-1.md](./phases/phase-b-1.md)。
2. **B-2 执行环境隔离**（待决 2）：工具在隔离的环境里执行，读不到 models.json、tga.db 和令牌。
   - 开始前要定：
     - 隔离到什么程度（文件、网络、进程），包括能不能访问阿里云的元数据服务；
     - 用什么实现：B-1 已有的 tga 账户、容器，还是 bubblewrap 这类沙箱；systemd 的加固选项（比如 `ProtectSystem`）一起定；
     - 读、写、编辑在后端进程里执行，bash 在子进程里，怎么一起限住；
     - 网页全文文件放在哪里（待决 5）；
     - 在本机 Windows 上开发时怎么办（B-1 起本机有 WSL2）。
   - 顺带：
     - 全仓审阅第 8 项（片段 environment 和工作文件夹只认后端主机）。
     - 第 9 项，B-1 在 WSL2 里核实属实：读工具在后端进程里打开、关闭一次 `server.lock`，另一个进程就能在同一个数据目录拿到单实例锁；读一次 `tga.db-shm`，另一个进程就能同时开始写 tga.db（读主文件 `tga.db` 不受影响）。B-1 不修，隔离以后工具碰不到数据目录。
     - 第 11 项，B-1 在 WSL2 里核实属实：环境变量过滤过的 bash 子进程，能从 `/proc/<后端进程号>/environ` 读到后端的全部环境变量，`ptrace_scope=1` 挡不住。服务器上 systemd 给服务的环境变量里有没有密钥，在 B-1 第 2 步检查。随隔离解决。
3. **B-3 敏感操作确认**：有风险的操作先经开发者批准再执行。
   - 开始前要定：
     - 哪些操作要确认、规则怎么写；
     - 等批准时，run 一直等着，还是先结束、批准后再接着做；
     - 开发者不在线时怎么办：提醒、后台任务都在没人看着时运行；
     - CLI 上怎么显示、怎么批准。

     pi-durable 1.5.0 只有 `beforeTool` 能拦下调用，没有"挂起这次调用、等批准"的现成机制。
   - 要覆盖：
     - 网页内容引发的操作：A-5 只在网页工具的结果开头加了一段提示，它不是防线（DECISIONS 2026-12-08）；
     - TGA.md 的写入：网页内容可能诱导模型往里写指令，之后所有对话都带着它（DECISIONS 2026-12-08）。
   - 顺带：
     - 全仓审阅第 13 项的其余部分（状态栏区分一直留着的提示和一次性的提示）、第 14 项（去控制序列去得太多，能藏住一段命令）、第 17 项（截断后的网页全文经 read 进入上下文时没有外部内容提示）；
     - [A-4 整体审查](./reviews/2026-12-07-a-4.md)记下的双向文字控制符（比如 U+202E）：CLI 显示工具的参数和输出时没有去掉，有的终端会按它重排文字，显示的命令可能和实际执行的不同。开发者要看着命令决定批不批，到时一并处理。
4. **B-4 长期笔记与检索**：TGA 能记下对话里学到的事，以后找得回来；每条记忆都能追溯到原始日志。记忆溯源从这里开始，B-9 整理时保持。
   - 开始前要定：
     - 记忆分层（待决 3）；
     - 存成文件还是存进 tga.db，怎么检索，历史对话能不能搜；
     - 怎么进上下文，和 TGA.md 怎么分工；
     - 每条记什么来源；
     - 外部内容诱导的写入怎么防；
     - 用户要求删除时怎么删（待决 4）。
   - 顺带：细化 TGA.md 每条内容的来源，现在手工编辑不记来源（DECISIONS 2026-12-08）。
5. **B-5 定时提醒**：到点醒来做事，开发者打开 CLI 时看得到。
   - 开始前要定：
     - 谁来建：模型用工具，还是开发者用命令；
     - 一次性和周期，时区；
     - 到点在原对话里接着做，还是开新对话；
     - 后端停机期间错过的补不补；
     - 怎么查看和取消。
6. **B-6 后台长任务与子 agent**。
   - 开始前要定：
     - 超过 10 分钟的命令怎么转到后台，结果怎么回到对话；
     - 子 agent 在前台还是后台，用什么工具和模型；
     - 子 agent 的对话带不带 TGA.md，在 /list 里列不列。
7. **B-7 用量与任务状态**，以及相应的斜杠命令。
   - 开始前要定：
     - 用量显示什么：token、费用，按对话还是合计；
     - 任务状态列哪些：提醒、后台任务、子 agent，还有备份（B-1 的备份失败时不提醒）；
     - 斜杠命令的样子。
   - 顺带：全仓审阅第 16 项（run 失败结束后，排队的消息留在收件箱；报告倾向在 CLI 上提示有几条没被回答）。
8. **B-8 skill**。
   - 开始前要定：
     - 用不用 Agent Skills 的 SKILL.md 格式；
     - 放在哪，怎么让模型知道有哪些；
     - 谁来写；
     - skill 带的脚本怎么执行。

     pi-durable 1.5.0 没有现成的 skill 扩展。
9. **B-9 记忆整理与自进化**（阶段 B 的重点）。
   - 开始前要定：
     - 什么时候整理；
     - 谁来整理、用什么模型；
     - 矛盾的记忆怎么处理；
     - 自进化能改什么（笔记、skill、TGA.md），哪些要确认；
     - 怎么回滚，怎么保持可溯源；
     - 花费上限。
10. **B-10 MCP**。
    - 开始前要定：
      - 配置写在哪、密钥放哪；
      - 本机（stdio）和远程（HTTP）服务都支持吗；
      - 工具多时怎么延迟加载；
      - 结果要不要加外部内容提示，调用要不要确认。

其他：改到对应代码时补测试（全仓审阅第 30 项）。
