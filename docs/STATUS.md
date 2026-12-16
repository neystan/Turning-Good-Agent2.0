# 项目状态

最后更新：2026-12-16。本文只记当前进度、待办和等待决定的问题；已经定下的事见 [DECISIONS.md](./DECISIONS.md)。

## 当前阶段

阶段 B 的十一个小阶段已完成，实施记录见下文归档清单。顺序和理由见 DECISIONS 2026-12-09 的“阶段 B 的拆分和顺序”和“阶段 B 增加浏览器小阶段”。B-3 后来不单独做，确认推后，见 DECISIONS 2026-12-10。B-5 之后补了 B-5b，排在 B-6 之前，见 DECISIONS 2026-12-11。B-1（上云）已在 2026-12-09 完成：

- 后端在阿里云的 Ubuntu 24.04 服务器上由 systemd 以 tga 账户常驻，开发者经 SSH 隧道用 CLI 连上去，阶段 A 的功能在云端逐项通过；
- CLI 用 `--config` 换配置文件（一份连服务器、一份连本机试新代码），令牌改为自己填，连不上时状态栏写明原因；
- 服务器每周把数据加密备份到开发者的 GitHub 私有仓库，实际恢复过一次；
- 测试在 Windows、WSL2 和 GitHub Actions 上都通过；全仓审阅第 9 至 12、15、20、26、28 项和 A-2 整体审查第 2 条已处理，或者有了结论（规格第 8 节）。

B-2（执行环境隔离）已在 2026-12-09 完成：服务器上的读、写、编辑、bash 改在一个 rootless Podman 容器里执行（规格 3.10、9.1，部署说明第 9 节）。

B-3（敏感操作确认）不单独做，也不在 B-4 里做，推后到 agent 能以开发者的名义对外操作的时候（DECISIONS 2026-12-10）。B-4（浏览器）已在 2026-12-10 完成：服务器的容器里装了 agent-browser 和 Chrome，agent 经 bash 用，每个对话一个浏览器，不登录（规格 3.10，部署说明第 9 节）。B-5（长期笔记与检索）已在 2026-12-10 完成：TGA 用 `note` 记、改、删笔记（全局或对话独享，每条记着来源），每条用户消息自动附上相关的几条，用 `recall` 搜笔记、搜所有对话的原话、看前后文（规格 3.14，部署说明第 5 节）。B-5b（笔记的向量检索）已在 2026-12-11 完成：自动附上、搜笔记、记一条后列出相似的，改用本机的向量模型（multilingual-e5-small）加关键词一起打分；模型第一次启动时下载，用不了时照关键词（规格 3.14，部署说明第 5 节）。B-6（定时任务，原名定时提醒）已在 2026-12-11 完成：TGA 用 `schedule` 建、列出、取消定时任务（5 段 cron，一次或周期，按服务器的系统时区），到点往建它的对话里送一条用户消息，模型照常回答；后端停机期间到点的，重启后补一次（规格 3.15）。B-7（后台长任务与子 agent）已在 2026-12-11 完成：Linux 上 bash 能设 `run_in_background` 在后台跑最多 2 小时，跑完、超时或被重启打断时往对话送一条消息；模型用 `subagent` 派子 agent 在后台做事，子 agent 在主对话的文件夹里有自己的工作文件夹，回答送回主对话，能追问、能停，开发者能 `/switch` 过去看；系统提示删掉了两句"先问用户"（规格 3.16、3.17）。B-8（用量与任务状态）已在 2026-12-12 完成：CLI 的状态栏一直显示当前对话累计的 token 数和估算的费用，`/usage` 看按模型分开的用量和所有对话的合计，`/tasks` 看所有对话里还在等的定时任务、还在跑的后台命令和正在干活的子 agent，两个命令都只看不操作；回答出错后还排着消息时，状态栏写明还有几条没回答、怎么办（顺带的全仓审阅第 16 项）（规格 6.8）。B-9（skill）已在 2026-12-12 完成：`/workspace/skills/` 下每个文件夹是一本 Agent Skills 格式的操作手册，系统提示里一直列着有哪些，任务对得上时 TGA 用 read 读手册、照着做，脚本用 bash 跑；开发者要求时，TGA 照两本内置的手册（后端每次启动时写进去）装网上现成的 skill、把做过的事写成 skill，开发者不提时不建、也不提议（规格 3.18，部署说明第 5 节）。

B-10（记忆整理，Dreaming）已于 2026-12-12 [完成并部署](./phases/done/phase-b-10.md)，正式环境尚未选择整理模型。首次用 `/model dream` 选择模型后，每天凌晨 3 点整理新增原话，更新笔记和 TGA.md 的用户一节。简报写在数据目录的 `dreaming.jsonl`。12 月 13 日的审查修复已部署，修正了中止后的重复读取，单段或单批累计失败 3 轮后不再重做。 整理新增的笔记改用短编号，档案移行后按行摘要核对来源。 新增 `/model dream off`，可关闭所有对话的记忆整理。

B-11（MCP）已于 2026-12-13 [完成云端隔离验收](./phases/done/phase-b-11.md#第-5-步实施记录2026-12-13)，2026-12-14 随阶段 B 全仓审阅的修复一起部署到服务器。服务器上还没有 `mcp.json`，没有开放任何 MCP 工具。

[阶段 B 全仓审阅](./reviews/2026-12-13-phase-b.md)（2026-12-13）的 14 项已于 2026-12-14 全部处理并部署，其中第 2、13、14 项只改文档。各项的等级和做法见审阅文档的[复核结论](./reviews/2026-12-13-phase-b.md#L192)，没有做的两个选择（MCP 同名换服务不改代码、备份顺序不改）见 DECISIONS 2026-12-14。

阶段 C（Router 层）的两个小阶段 C-1、C-2 都已完成：决定见 DECISIONS 2026-12-15"Router 层（阶段 C）"。C-1 已于 2026-12-15 [完成并上线](./phases/done/phase-c-1.md)：根对话 #1 是 Router，只有工具 `worker`，把开发者的每句话派给 worker；worker 每答完一轮，Router 的对话里多一条回报，CLI 显示回答全文；`/list` 写 worker 的标题。上线时服务器换成了全新的数据（旧数据在当天的备份里）。用真实模型实测，大部分派得对，"分不清时问"没做到、`previous` 被误用。2026-12-16 清掉测试数据、在干净的 Router 上复测，又看到 Router 会再建一个《日常》、worker 不知道自己是谁；开发者定了四处修改（阶段文档 9.7）：标题"日常"留给《日常》、派活的提示写明收到的 worker、删掉 `previous`、接受分不清时不问。已推送并上线（f0aa2fe），清掉数据用同样的 31 句复测：没有再建《日常》，worker 没再把自己当成别人，改派时 Router 用背景带上了前一句；分不清时还是不问，但常会点明别的可能。这次复测的数据在 C-2 上线时清掉了（DECISIONS 2026-12-16"C-1 留下的几件"）。收尾的改错检查和[整体审查](./reviews/2026-12-15-c-1.md)已做完。C-2（记忆跟上）已于 2026-12-16 [完成并上线](./phases/done/phase-c-2.md)：记忆整理和搜对话只读 worker，派来的消息只取开发者的原话；一句话拆给几个 worker 时，几边提取的候选放进同一批；搜对话和看前后文的标题和 `/list` 一样；Router 压缩时用专用的三栏摘要；卡片和 `list` 写明一共几个，派活的备注写明不用向用户复述。服务器上用 deepseek-flash 隔离实测通过；上线时清掉了 C-1 复测的数据，正式环境还没选整理模型（见待办）。B-3 继续推后。

已完成：

- 记忆系统第二轮综合评测（2026-12-14）已完成，首评分和证据已封存。日常记忆组均值 97.50%，加夜间整理组 98.00%，三次配对未显示稳定收益。保持当前实现，暂不开第三轮。见[评测摘要](./reviews/2026-12-14-memory-eval-r2.md)和[完整报告（本地，仓库外）](../../tga-memory-eval-b10-r2/REPORT.md)。
- 阶段 A 的六个小阶段 A-1（最小闭环）、A-2（多对话）、A-3（模型管理）、A-4（本地工具）、A-5（网页工具）和 A-6（TGA.md）（A-1、A-2 在 2026-12-06，A-3、A-4 在 2026-12-07，A-5、A-6 在 2026-12-08），收尾修复和最后的改错检查也已做完；B-1（2026-12-09），收尾的改错检查、整体审查和审查后的两处修复也已做完（另外两条开发者决定不处理，见审查报告）；B-2（2026-12-09），收尾的改错检查和整体审查已做完；审查发现的 2 条 M 级问题（都在备份上）和 4 条 L 级问题都已修；B-4（2026-12-10），收尾的改错检查和整体审查已做完，审查发现的 1 条 L 级问题开发者决定不处理（见审查报告）；B-5（2026-12-10），收尾的改错检查和整体审查已做完，审查发现的 1 条 M 级和 1 条 L 级问题已修，另 1 条 L 级暂不处理（见审查报告）；B-5b（2026-12-11），收尾的改错检查已做完；B-6（2026-12-11），收尾的改错检查和整体审查已做完，审查发现的 3 条 L 级问题开发者决定不处理（见审查报告）；B-7（2026-12-11），开发者让我自主做完，收尾的改错检查和整体审查已做完，审查发现的 6 条 L 级问题两条改了代码、一条补了文档、三条不处理（见审查报告），实施时我定的取舍开发者看过，都同意；B-8（2026-12-12），收尾的改错检查和整体审查已做完，审查发现的 2 条 L 级问题开发者决定不处理（见审查报告）；B-9（2026-12-12），收尾的改错检查和整体审查已做完，审查发现的 1 条 M 级问题已修，1 条 L 级问题开发者决定不处理（见审查报告）。 B-10（2026-12-12）的改错检查、整体审查和云端隔离实测已完成，审查发现的 2 条 M 级问题均已修复。C-1（2026-12-15），我按开发者授权自主做完，收尾的改错检查和整体审查已做完；审查发现的 M 级第 1、2 条 2026-12-16 处理了（删掉 `previous`、接受分不清时不问，见审查报告）；第 3 条和 3 条 L 级问题同一天开发者定了，第 5 条并进 C-2，其余不处理（DECISIONS 2026-12-16"C-1 留下的几件"）。C-2（2026-12-16），收尾的改错检查和整体审查已做完，审查发现的 2 条 L 级问题：第 1 条开发者定整组分批，当天改了；第 2 条先在正式使用中看（见待办）。
- 当前行为见 [SPEC.md](./SPEC.md)，代码怎么组织见 [ARCHITECTURE.md](./ARCHITECTURE.md)，服务器上怎么装、怎么操作见 [deploy/README.md](../deploy/README.md)。
- 阶段文档已归档到 [phases/done/phase-a-1.md](./phases/done/phase-a-1.md)、[phases/done/phase-a-2.md](./phases/done/phase-a-2.md)、[phases/done/phase-a-3.md](./phases/done/phase-a-3.md)、[phases/done/phase-a-4.md](./phases/done/phase-a-4.md)、[phases/done/phase-a-5.md](./phases/done/phase-a-5.md)、[phases/done/phase-a-6.md](./phases/done/phase-a-6.md) 、[phases/done/phase-b-1.md](./phases/done/phase-b-1.md)、[phases/done/phase-b-2.md](./phases/done/phase-b-2.md)、[phases/done/phase-b-4.md](./phases/done/phase-b-4.md)、[phases/done/phase-b-5.md](./phases/done/phase-b-5.md)、[phases/done/phase-b-5b.md](./phases/done/phase-b-5b.md) 、[phases/done/phase-b-6.md](./phases/done/phase-b-6.md) 、[phases/done/phase-b-7.md](./phases/done/phase-b-7.md)、[phases/done/phase-b-8.md](./phases/done/phase-b-8.md)、[phases/done/phase-b-9.md](./phases/done/phase-b-9.md)、[phases/done/phase-b-10.md](./phases/done/phase-b-10.md)、[phases/done/phase-b-11.md](./phases/done/phase-b-11.md)、[phases/done/phase-c-1.md](./phases/done/phase-c-1.md) 和 [phases/done/phase-c-2.md](./phases/done/phase-c-2.md)。
- 整体审查报告：A-1 见 [reviews/2026-12-06-a-1.md](./reviews/2026-12-06-a-1.md)，A-2 见 [reviews/2026-12-06-a-2.md](./reviews/2026-12-06-a-2.md)，A-3 见 [reviews/2026-12-07-a-3.md](./reviews/2026-12-07-a-3.md)，A-4 见 [reviews/2026-12-07-a-4.md](./reviews/2026-12-07-a-4.md)，A-5 见 [reviews/2026-12-08-a-5.md](./reviews/2026-12-08-a-5.md)，A-6 见 [reviews/2026-12-08-a-6.md](./reviews/2026-12-08-a-6.md)，B-1 见 [reviews/2026-12-09-b-1.md](./reviews/2026-12-09-b-1.md)，B-2 见 [reviews/2026-12-09-b-2.md](./reviews/2026-12-09-b-2.md)，B-4 见 [reviews/2026-12-10-b-4.md](./reviews/2026-12-10-b-4.md)，B-5 见 [reviews/2026-12-10-b-5.md](./reviews/2026-12-10-b-5.md)，B-6 见 [reviews/2026-12-11-b-6.md](./reviews/2026-12-11-b-6.md)，B-7 见 [reviews/2026-12-11-b-7.md](./reviews/2026-12-11-b-7.md)，B-8 见 [reviews/2026-12-12-b-8.md](./reviews/2026-12-12-b-8.md)，B-9 见 [reviews/2026-12-12-b-9.md](./reviews/2026-12-12-b-9.md)，B-10 见 [reviews/2026-12-12-b-10.md](./reviews/2026-12-12-b-10.md)，B-11 见 [reviews/2026-12-13-b-11.md](./reviews/2026-12-13-b-11.md)，C-1 见 [reviews/2026-12-15-c-1.md](./reviews/2026-12-15-c-1.md)，C-2 见 [reviews/2026-12-16-c-2.md](./reviews/2026-12-16-c-2.md)；阶段 A 全仓审阅见 [reviews/2026-12-08-phase-a.md](./reviews/2026-12-08-phase-a.md)。

产品方向、分阶段范围和云端架构已定（见 DECISIONS.md 2026-12-03 至 2026-12-05）。

## 等待开发者决定

1. 不急：工作文件夹大了以后怎么备份。现在它的包超过 2000 MiB 就不备份它，tga.db 等照常（DECISIONS 2026-12-09"备份分成两个包，工作文件夹单独打、有上限"）。B-9 起 skill 也放在工作文件夹里（`workspace/skills/`），跟着这个包。可以接受现状，也可以只备份一部分、分卷，或者换成增量备份的工具；后几种要改 B-1 定下的做法。服务器上的工作文件夹现在很小。
2. Windows 本机模式下，后端被强行结束时正在执行的命令结束不掉，`execution-env.test.ts` 的"后端被强行结束后，正在执行的命令也被结束"在开发者的电脑上从 PowerShell 跑时一直失败（2026-12-10 发现，撤下 B-4 的改动也一样）。原因：Git 不在 Program Files 里，bash 是经 PATH 找到的；PowerShell 的 PATH 里先找到 Git 的 `bin\bash.exe`，它只是个启动器，真正执行命令的是它再启动的 `usr\bin\bash.exe`；pi-env 在 Windows 上只结束得了命令自己的那个进程（它的 `docs/protocol.md`）。从 Git Bash 里跑时 PATH 先找到 `usr\bin\bash.exe`，这一条就通过（B-4 收尾时核实）。服务器是 Linux，不受影响。要不要修、怎么修（比如让本机模式直接用 `usr\bin\bash.exe`），等开发者决定（规格第 8 节"后端重启"）。
3. 不急：要不要给 `tga.service` 加 `ProtectHome=`，让后端写不了 `/home`、`/run/user`（规格 9.1）。加之前要先试 `podman exec` 还能不能用；后端借 Podman 本来就能以 tga 的身份写东西，加了作用有限。

## 参考资料

此前的调研初稿保留在 `docs/research/`，可作为重新讨论的参考：

- [agent-harness-survey.md](./research/agent-harness-survey.md)：dsh、Pi、Hermes 等知名 agent harness。
- [super-agent.md](./research/super-agent.md)：DeepSeek Super-agent 的设计文章与原型。
- [pi-durable.md](./research/pi-durable.md)：pi-durable 1.5.0。
- [claude-projects-always-on.md](./research/claude-projects-always-on.md)：Claude 2026 年下半年的 Projects 改版与《Building always-on agents》。
- [web-search-fetch.md](./research/web-search-fetch.md)：免费的网页搜索与网页抓取方案。
- [cloud-architecture.md](./research/cloud-architecture.md)：Router 与 worker 上云后的部署、通信和传输层。
- [agent-cloud-computer.md](./research/agent-cloud-computer.md)：个人 agent 和 agent 平台怎么给 agent 配云电脑（隔离、保留和重建、密钥、网络），B-2 前调研（2026-12-09）。
- [agent-browser.md](./research/agent-browser.md)：agent 怎么操作浏览器、浏览器在哪运行、怎么查看和接管、登录、对外操作走接口还是浏览器、确认怎么做，B-4 前调研（2026-12-10）。
- [agent-memory.md](./research/agent-memory.md)：agent 的长期记忆分几层、谁来记、怎么存和检索、怎么进上下文、记什么来源、怎么防投毒、怎么连同派生的内容一起删，B-5 前调研（2026-12-10）。
- [agent-scheduled-tasks.md](./research/agent-scheduled-tasks.md)：agent 的定时任务谁来建、时间怎么表示（时区、夏令时）、到点在哪跑、停机错过的补不补、醒来那一轮给模型什么、怎么让不在线的用户看到、怎么防失控和提示注入，以及 pi-durable 1.5.0 的睡眠和唤醒，B-6 前调研（2026-12-10）。
- [agent-background-subagents.md](./research/agent-background-subagents.md)：agent 的后台命令（怎么转到后台、跑完怎么告诉模型、重启以后怎样）和子 agent（前台还是后台、带不带父对话和记忆、用什么工具和模型、子会话给不给人看、上限和花费），以及 pi-durable 1.5.0 的子代理和 pi-env 起的后台进程，B-7 前调研（2026-12-11）。
- [agent-memory-consolidation.md](./research/agent-memory-consolidation.md) 介绍 agent 什么时候从对话里提取和整理笔记，怎么处理冲突、过期和遗忘，怎么把做过的事写成 skill，哪些改动要确认，怎么查来源、撤销和限制花费，以及 pi-durable 1.5.0 的压缩和后台任务，B-10 前调研（2026-12-12）。
- [agent-router.md](./research/agent-router.md)：协调者加多个执行会话的产品怎么派活、结果怎么到用户、用户直接进执行会话时协调者怎么知道、协调者记什么，Super-agent 原型的提示词和工具，以及 pi-durable 1.5.0 里每个对话单独的配置、输入和写入、回答完以后的钩子，阶段 C 前调研（2026-12-14）。

这些文档里引用的旧决策和 STATUS 编号（如"DECISIONS 2026-10-31""STATUS 待决 5"）已经失效，原文见 git 历史。

## 待办

**阶段 C（Router 层）**　决定见 DECISIONS 2026-12-15"Router 层（阶段 C）"。

1. C-2 上线以后：开发者用 `/model dream` 开启记忆整理（部署说明 3.2 第 5 步）；第一次凌晨整理以后看 `dreaming.jsonl` 的最后一行，没有失败（[阶段文档](./phases/done/phase-c-2.md)完成标准第 6 条的后半）。
2. [C-2 整体审查](./reviews/2026-12-16-c-2.md)第 2 条：拆开的那句话，worker 末尾还说"不归我"，或者把另一件也做了。先在正式使用中看，常出现再由开发者定要不要把备注写具体。（第 1 条 2026-12-16 已按开发者定的整组分批改了。）

**MVP 全仓审阅后的整理（2026-12-16）**　审阅报告开发者定了不提交。头八个提交已做完：三处缺陷修复（备注和标题里的换行、后台命令的路径加引号、测试时限），通用的函数和类型归位（`shared/text.ts`、`shared/time-parts.ts`、`shared/serial-queue.ts`、`server/storage.ts`），编号和请求编号集中到 `header-line.ts`，工具结果和回报条目的类型约定（`protocol/details.ts`），依赖方向写进架构说明第 3 节并由 `test/dependencies.test.ts` 检查。README 也已更新。剩下的：

1. 文档：DECISIONS 删掉废弃的条目和要点，追加 2026-12-16 的决定（审阅后的整理怎么做、依赖方向要自动检查、文档只删过期和废弃的）；规格改掉过期的几处，写明 `/usage` 的合计为什么不含记忆整理和 Router 压缩；本文删掉已完成的叙述；AGENTS 加三条规则、REVIEW 小改，草稿等开发者看过再提交。
2. 照已经定好的样子把各处换过去，行为不变：合并空白、数字数、截断统一用 `shared/text.ts`，同名不同义的函数改名；剩下的翻页循环用 `storage.ts` 的 `scanAll()`；剩下的排队用 `SerialQueue`；任务的 `abort` 样板、"已中止"、给模型的一段文字 `text()` 各用一个函数；取对话标题、按时间找条目编号各合成一份；校验报错的对照表和严格 UTF-8 解码器各合成一份；注释里指向阶段文档和审查编号的出处改成指向规格。
3. `dreaming/`、`mcp/` 的写法和其余模块不一样，这次没动。下次改记忆整理时，先把 `dreaming/run.ts` 的 `runDreaming()`（一个函数 200 行，里面 6 个函数共用可变状态）拆成能单独测的几块。

**后续工作**　下文未标明阶段的“全仓审阅第 N 项”仍指[阶段 A 全仓审阅](./reviews/2026-12-08-phase-a.md)。

- B-11 之后再考虑凭据代理和需要密钥的 skill 脚本。容器内的程序用占位符发请求，由容器外的代理给指定服务的请求加上真实密钥。
- 浏览器登录（保存登录状态、让开发者看到和接管浏览器）和对外操作的确认：B-4 不做（DECISIONS 2026-12-10），有了具体需要再开小阶段。原 B-3 顺带的几项到时一起做：全仓审阅第 13 项的其余部分（状态栏区分一直留着的提示和一次性的提示）、第 14 项（去控制序列去得太多，能藏住一段命令）、第 17 项（截断后的网页全文经 read 进入上下文时没有外部内容提示，浏览器读进来的页面也一样），以及 [A-4 整体审查](./reviews/2026-12-07-a-4.md)记下的双向文字控制符（CLI 显示时没有去掉，显示的内容可能和实际执行的不同）。
- 删除整个对话：B-5 不做，以后在客户端提供手动删除的入口，到时再定怎么删（DECISIONS 2026-12-10"长期笔记与检索（B-5）"）。架构约束要求连同派生的内容一起删：它独享的笔记、来源里有它的全局笔记、附上记录、全文索引、工作文件夹、它派出的子 agent 的对话（B-7 起，子对话不能单独关闭或删除），以及属于它的定时任务（还在等的先取消；结束了的任务记录一直留在 tga.db 里，里面有内容，[B-6 整体审查](./reviews/2026-12-11-b-6.md)第 1 条）、后台命令和送信任务的记录（里面有命令原文和发给子 agent 的消息，[B-7 整体审查](./reviews/2026-12-11-b-7.md)第 2 条）。B-10 还要清理 `tga.db` 的整理进度、待重读范围、待处理候选、运行断点和写入清单，以及档案来源和 `TGA.md` 用户一节由该对话派生的内容。pi-durable 1.5.0 没有删除对话或条目的接口。删除的逻辑不管备份，删掉的数据仍留在已有的备份里（DECISIONS 2026-12-09"备份改为每周一次，旧备份不删"）。
- 改到对应代码时补测试（全仓审阅第 30 项）。
- 删过一次笔记以后，所有对话的附上记录都留在内存里，随用量增长（[B-5 整体审查](./reviews/2026-12-10-b-5.md)第 3 条）。暂不处理，以后做删除整个对话、或者附上记录明显变大时一起改。
- WSL 里全量跑时，网关那条测试（关闭时最多等 5 秒）偶尔失败：关闭只等了 3.5 秒左右，按测试里的注释是推送没卡住、没测到要测的情况，可能是 #1 正忙着处理那 20 条大消息，等的 1 秒里 watch 还没开始推送，没有核实；单独重跑都通过。Windows 上全量跑时偶发的超时（模型请求、网页抓取）2026-12-16 处理了：每条测试的时限调到 20 秒，最多 8 个进程同时跑（`vitest.config.ts`），之后四轮全量都通过；再出现时记在这里。
- WSL 的 `test/background.test.ts` 偶尔把执行了 `sleep 1` 的后台命令报告成“不到 1 秒”。B-11 第 1 步验收时遇到，单独复跑这条用例又能通过；C-2 第 1 步全量跑时又遇到一次，单独重跑这个文件通过；2026-12-16 验证后台命令的路径加引号时又遇到一次，重跑通过。待查计时偏差的原因。
