# 项目状态

最后更新：2026-12-03。本文只记当前进度、待办和等待决定的问题；已经定下的事见 [DECISIONS.md](./DECISIONS.md)。

## 当前阶段

阶段 0：规划。pi-durable 1.5.0 已学完，Super-agent 和 pi-durable 的调研初稿待审阅。工具链、包名、存储和第一个渠道已定，下一步讨论插件系统和上下文组装。还没有任何代码。

## MVP 路线

每一步都要能独立运行。开始某一步之前，先在 `docs/phases/` 下写阶段文档并经所有者确认。

| 步骤 | 内容 | 验证方式 | 状态 |
| --- | --- | --- | --- |
| M1 | 最简单的 runtime：消息进来 → 记录原始日志 → 按状态组装上下文 → agent loop → 回复 | 能连续对话；上下文始终在预算内；交替聊多个话题时旧话题不混入回答，切回旧话题能接上 | 未开始 |
| M2 | 核心档案：后台提取，写入前与已有事实比对 | 聊几天后能准确说出关于用户的关键事实 | 未开始 |
| M3 | 承诺：创建、去重、状态流转、到点前核实后提醒 | 交代 20 件事，无遗漏、无重复、不提醒已完成的事 | 未开始 |
| M4 | 时间线：每日日记、早间简报、晚间回顾 | 连续一周，日记与实际一致 | 未开始 |
| M5 | 检索与话题：混合检索、翻记录工具、话题分配 | 测试集召回率达标；交替聊多个话题不混淆 | 未开始 |

M1 之后各步骤的顺序和内容会在 M1 完成后重新确认。

## 等待所有者决定

阻塞 M1：

1. 插件系统的具体设计：内核与插件的边界、首批开放哪些扩展点、如何利用 pi-durable 的 Extension 与 Registry。调研初稿见 [research/agent-harness-survey.md](./research/agent-harness-survey.md)、[research/super-agent.md](./research/super-agent.md) 和 [research/pi-durable.md](./research/pi-durable.md)。
2. 上下文"每轮按当前状态重新组装"与 prompt cache 的冲突：调研中 dsh、Pi、Hermes 都把稳定的缓存前缀当作硬约束，OpenHands 则接受定期破坏缓存。需要决定上下文如何划分稳定前缀和每轮重组的部分。另外，系统内部暂定为多个相互独立的上下文（见 DECISIONS.md 2026-10-31），还需要决定如何划分它们，以及它们之间是否联系、如何联系。

不着急：

3. M1 之后的第二个渠道：飞书机器人还是网页界面。
4. 执行环境隔离：工具在沙箱里运行，还是执行前让用户确认。MCP 和 skill 的接入方式都取决于它。
5. 手机端的长期方案：自建 App，还是继续使用 IM 渠道。
6. 何时从本地运行切换到云服务器。

## 待办

1. 确定维护文档（AGENTS.md、CLAUDE.md、docs/REVIEW.md、docs/STATUS.md、docs/DECISIONS.md）。
2. 和所有者讨论调研初稿（Pi、Hermes、DeepSeek harness 已初读，另含 Letta、Graphiti、mem0、OpenHands、Codex CLI 的特色；2026-11-27 新增 Super-agent 和 pi-durable 两份），据此确定插件系统和上下文组装方案。
3. 写规格（`docs/SPEC.md`）和架构说明（`docs/ARCHITECTURE.md`）的初版。
4. 写 M1 的阶段文档。
