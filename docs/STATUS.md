# 项目状态

最后更新：2026-12-06。本文只记当前进度、待办和等待决定的问题；已经定下的事见 [DECISIONS.md](./DECISIONS.md)。

## 当前阶段

阶段 A-1：收尾中。第 1 到 6 步已完成，完成标准第 11 到 14 条已由开发者在真实终端里手动验证通过（2026-12-06）。第 7 步（收尾）的整体审查已完成，报告见 [reviews/2026-12-06.md](./reviews/2026-12-06.md)；正在修复审查发现的 M 级问题（见待办第 1 条），修完再写规格和架构说明、归档阶段文档。分步计划见阶段文档 [phases/phase-a-1.md](./phases/phase-a-1.md)。产品方向、分阶段范围和云端架构已定（见 DECISIONS.md 2026-12-03 至 2026-12-05），阶段 A 已拆成小阶段（见待办）。

## 等待开发者决定

1. 阶段 C 前：Router 怎么把 worker 的结果告诉用户，怎么了解用户直接在 worker 里的对话。还要先验证：Router 的消息并入用户正在进行的 run 时，这条消息怎么结束。
2. 上云前：服务器放在国内还是海外。
3. 上云时：执行环境隔离。目前模型可以通过 bash 和读文件工具读到 models.json 里的密钥和 tga.db；阶段 A 只在开发者自己的电脑上运行，暂时接受，上云时一并解决。
4. 阶段 B：记忆分层的具体设计。
5. 写规格时：用户要求删除数据时怎么删。架构约束要求删除时连同派生内容一起删除，但 pi-durable 1.5.0 的 README 和规范里没有删除对话或条目的接口。
6. 上云前：tga.db 怎么备份。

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

阶段 A 拆成以下小阶段，按顺序进行。每个小阶段开始前，先和开发者讨论完它的待定问题（包括完成标准），再写阶段文档（`docs/phases/phase-a-N.md`）。

1. A-1 最小闭环：在 CLI 里和一个模型连续对话，断线重连、后端重启都不丢内容。阶段文档：[phase-a-1.md](./phases/phase-a-1.md)。收尾前先修整体审查发现的问题（见[审查报告](./reviews/2026-12-06.md)第 1 到 3 条）：
   1. 后端关闭时，遇到不读数据的客户端会一直等下去。
   2. 超过 1 MiB 的消息让 CLI 每秒重连一次，永远发不出去。
   3. 没有接 pi-durable 的 onReport：后台出错时后端日志没有记录，存储出错后后端仍在运行但已不能用。
2. A-2 多对话：/new、/list、/switch，每个对话有自己的文件夹。开始前要定：对话的名字；看着一个对话时，怎么知道别的对话忙闲、有没有新回复；对话编号不连续（pi-durable 的对话和条目等共用一个计数器），/list 和 /switch 怎么让用户选对话。
3. A-3 模型管理：/model 添加和切换，改 models.json 不用重启。开始前要定：配置写错时的处理。
4. A-4 本地工具：读、写、编辑文件和 bash。开始前要定：bash 的环境变量白名单、当前时间怎么提供。
5. A-5 网页工具：网页搜索和网页抓取。开始前要定：Exa 不可用时的备用方案。
6. A-6 用户画像：所有对话共用一份画像。开始前要定：画像的内容、存放和更新方式。
