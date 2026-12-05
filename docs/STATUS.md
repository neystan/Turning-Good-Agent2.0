# 项目状态

最后更新：2026-12-05。本文只记当前进度、待办和等待决定的问题；已经定下的事见 [DECISIONS.md](./DECISIONS.md)。

## 当前阶段

阶段 0：重新规划。产品方向、分阶段范围和云端架构已定（见 DECISIONS.md 2026-12-03 至 2026-12-05）。下一步写规格、架构说明和阶段 A 的阶段文档。还没有任何代码。

## 等待开发者决定

1. 阶段 C 前：Router 怎么把 worker 的结果告诉用户，怎么了解用户直接在 worker 里的对话。
2. 上云前：服务器放在国内还是海外。
3. 上云时：执行环境隔离。目前模型可以通过 bash 和读文件工具读到 models.json 里的密钥和 tga.db；阶段 A 只在开发者自己的电脑上运行，暂时接受，上云时一并解决。
4. 阶段 B：记忆分层的具体设计。
5. 写规格时：用户要求删除数据时怎么删。架构约束要求删除时连同派生内容一起删除，但 pi-durable 1.5.0 的 README 和规范里没有删除对话或条目的接口。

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

1. 写规格（`docs/SPEC.md`）和架构说明（`docs/ARCHITECTURE.md`）。
2. 写阶段 A 的阶段文档（`docs/phases/`），按步骤实施。
