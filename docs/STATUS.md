# 项目状态

最后更新：2026-12-06。本文只记当前进度、待办和等待决定的问题；已经定下的事见 [DECISIONS.md](./DECISIONS.md)。

## 当前阶段

阶段 A-1（最小闭环）已完成（2026-12-06）。
- 当前行为见 [SPEC.md](./SPEC.md)，代码怎么组织见 [ARCHITECTURE.md](./ARCHITECTURE.md)。
- 阶段文档已归档到 [phases/done/phase-a-1.md](./phases/done/phase-a-1.md)，整体审查报告见 [reviews/2026-12-06.md](./reviews/2026-12-06.md)。

正在进行 A-2（多对话）：第 1 步（协议和后端的新建、列出对话）、第 2 步（CLI 连接层的新建、列出、切换和记住当前对话）、第 3 步（CLI 界面的斜杠命令、命令菜单和对话列表）已完成，下一步是第 4 步（开发者手动验证和收尾），分步计划见阶段文档 [phases/phase-a-2.md](./phases/phase-a-2.md)。产品方向、分阶段范围和云端架构已定（见 DECISIONS.md 2026-12-03 至 2026-12-05），阶段 A 已拆成小阶段（见待办）。

## 等待开发者决定

1. 阶段 C 前：Router 怎么把 worker 的结果告诉用户，怎么了解用户直接在 worker 里的对话。还要先验证：Router 的消息并入用户正在进行的 run 时，这条消息怎么结束。
2. 上云前：服务器放在国内还是海外。
3. 上云时：执行环境隔离。目前模型可以通过 bash 和读文件工具读到 models.json 里的密钥和 tga.db；阶段 A 只在开发者自己的电脑上运行，暂时接受，上云时一并解决。
4. 阶段 B：记忆分层的具体设计。
5. 阶段 B 前：用户要求删除数据时怎么删。架构约束要求删除时连同派生内容一起删除，但 pi-durable 1.5.0 的 README 和规范里没有删除对话或条目的接口。阶段 B 开始有从原始日志派生的记忆，删除的做法要和派生的设计一起定。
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

阶段 A 拆成 A-1 到 A-6 六个小阶段，按顺序进行，A-1 已完成。每个小阶段开始前，先和开发者讨论完它的待定问题（包括完成标准），再写阶段文档（`docs/phases/phase-a-N.md`）。

1. A-2 多对话：/new、/list、/switch。待定问题已和开发者讨论完，阶段文档见 [phases/phase-a-2.md](./phases/phase-a-2.md)。
2. A-3 模型管理：/model 添加和切换，改 models.json 不用重启。开始前要定：配置写错时的处理。
3. A-4 本地工具：读、写、编辑文件和 bash，以及每个对话的工作文件夹（从 A-2 挪来）。开始前要定：bash 的环境变量白名单、当前时间怎么提供、工作文件夹放在哪里。
4. A-5 网页工具：网页搜索和网页抓取。开始前要定：Exa 不可用时的备用方案。
5. A-6 用户画像：所有对话共用一份画像。开始前要定：画像的内容、存放和更新方式。
