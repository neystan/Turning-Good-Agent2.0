# 项目状态

最后更新：2026-12-03。本文只记当前进度、待办和等待决定的问题；已经定下的事见 [DECISIONS.md](./DECISIONS.md)。

## 当前阶段

阶段 0：重新规划。2026-12-03 开发者推翻了此前的路线和架构决定，正在重新讨论 TGA 应该怎么做。还没有任何代码。

## 等待开发者决定

1. 产品形态与路线：TGA 具体做成什么样、第一个版本包含什么、分几步实现。
2. 架构与技术选型：在产品形态确定之后重新讨论。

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

1. 和开发者重新讨论产品形态与路线。
2. 讨论结果写入 DECISIONS.md，再写规格（`docs/SPEC.md`）、架构说明（`docs/ARCHITECTURE.md`）和第一个阶段文档。
