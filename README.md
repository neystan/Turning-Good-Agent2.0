# Turning-Good-Agent 2.0（TGA）

**简体中文** · [English](README.en.md)

[![CI](https://github.com/neystan/Turning-Good-Agent2.0/actions/workflows/ci.yml/badge.svg)](https://github.com/neystan/Turning-Good-Agent2.0/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![Node.js >= 24](https://img.shields.io/badge/node-%3E%3D24-brightgreen)](https://nodejs.org)

一个自己部署、一直在线的个人 AI 助手。你只跟一个 Router 说话，它把每件事交给记得来龙去脉的 worker 去办。

TGA 跑在你自己的服务器或电脑上，你用命令行客户端连上去跟它说话。不用自己管理会话：Router 只负责分派，每块事由一个 worker 接着办，worker 的回答都回到你面前的这一个对话里。它会记笔记、定时做事、在后台跑长任务，断线和重启都不丢进度。对话存在一个 SQLite 文件里，笔记和用户画像是普通的 Markdown 文件，都在你自己的机器上；会发到外面的内容见[安全须知](#安全须知)。

目前是个人项目：一个人用、自己部署，只有命令行客户端。

## 现在能做什么

| 能力 | 说明 |
|---|---|
| 一个入口 | 平时只跟 Router（1 号对话）说话。它自己不回答，只决定每句话交给哪个 worker：一块事一个 worker，零碎的话交给《日常》。worker 的回答原样出现在 Router 这里；也可以切进某个 worker 直接跟它说。 |
| 长期记忆 | 学到的事记成笔记，一条一件事，记着来源；笔记是 Markdown 文件，可以直接看、直接改。你发的每条消息后面，自动附上几条相关的笔记，用本机的向量模型加关键词来找；还能搜以前对话里的原话。可选的每晚整理会合并、更新笔记。 |
| 用户画像 | 所有对话共用一份 `TGA.md`，写着你是谁、希望它怎么称呼和回答你、做事的规矩。可以直接编辑，也可以让它改。 |
| 定时任务 | 说一句"每天早上 9 点给我发一份简报"，到点它往对话里送一条消息，照常处理；停机期间错过的，重启后补一次。 |
| 后台干活 | 超过 10 分钟的命令放到后台跑（只在 Linux 上）；又长又多步的活派子 agent 去做，做完把结果送回原来的对话。 |
| 自己的电脑 | 部署在服务器上时，读写文件和 bash 在一个 rootless Podman 容器里执行：agent 在里面是 root，能装软件、能用浏览器（不登录网站），但读不到密钥和对话数据。 |
| 扩展 | skill（Agent Skills 的 SKILL.md 格式）和 MCP 服务（HTTP 或 stdio），所有对话共用。 |
| 不怕断 | 断线重连、后端重启甚至崩溃以后，对话不丢，没答完的回答重新生成。 |
| 换模型 | 每个对话可以单独换模型。pi-ai 内置的厂商只填密钥就能用，兼容 OpenAI 接口的也能加。 |
| 花费看得见 | 状态栏一直显示当前对话用了多少 token、估算花了多少钱；`/usage` 看按模型分开的用量，`/tasks` 看后台在干什么。 |

## 它是怎么搭起来的

下图是部署在服务器上的样子：

```mermaid
flowchart LR
    subgraph serve["tga serve：一个常驻的后端进程"]
        router["Router（1 号对话）<br/>只决定交给谁"]
        workers["worker<br/>一块事一个对话"]
        memory[("记忆<br/>笔记和对话索引")]
    end
    cli["tga cli<br/>你的电脑"] -- "WebSocket，连服务器时经 SSH 隧道" --> router
    router -- "派活" --> workers
    workers -- "回答原样回报" --> router
    workers <--> memory
    workers -- "读写文件、bash、浏览器" --> box["容器<br/>agent 自己的电脑"]
    workers -- "请求" --> llm["模型厂商"]
```

- Router 和所有 worker 在同一个后端进程里，共用一个 SQLite 数据库 `tga.db`；每个 worker 就是一个普通的对话。
- 原始对话只追加、不修改，是唯一的事实来源；笔记和摘要都从它派生，能追溯到来源。
- 每次请求模型前，上下文按当前状态重新组装：TGA.md、相关的笔记、各 worker 的近况都是现拼的。
- 记忆整理、建索引这类重活放在后台，不耽误回答。
- 客户端只是窗口：从哪里连上，看到的内容都一样。

代码怎么组织见 [ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 快速上手

在自己的电脑上试用。需要 Node.js 24 或更新；在 Windows 和 Ubuntu 24.04 上验证过。Windows 上还要装 [Git for Windows](https://gitforwindows.org/)，bash 工具用的是其中的 Git Bash。

> [!WARNING]
> 这样运行没有隔离：模型的工具以你的账户执行，能读、改、删你能访问的任何文件，也能联网，执行前不确认。只适合试用，见[安全须知](#安全须知)。

1. 安装：

   ```bash
   git clone https://github.com/neystan/Turning-Good-Agent2.0.git
   cd Turning-Good-Agent2.0
   npm install    # Linux x64 上用 ONNXRUNTIME_NODE_INSTALL=skip npm install，不下载用不到的 CUDA 文件
   npm link       # 之后就有 tga 命令
   ```

2. 写模型配置 `~/.tgagent/server/models.json`（Windows 上是 `C:\Users\<用户名>\.tgagent\server\models.json`，目录不存在就先建好），用 UTF-8 保存：

   ```json
   { "providers": { "deepseek": { "apiKey": "<你的密钥>" } } }
   ```

   pi-ai 内置的厂商只写密钥就行；兼容 OpenAI 接口的自定义厂商和完整的格式见 [SPEC.md](docs/SPEC.md) 第 4 节。以后也可以在客户端里用 `/model add` 添加。

3. 启动后端，再在另一个终端打开客户端：

   ```bash
   tga serve
   tga cli
   ```

   第一次运行 `tga cli` 会建好 `~/.tgagent/cli/config.json`，提示里面没有 token，然后退出。把 `~/.tgagent/server/token` 的内容填进它的 `token` 字段，再运行一次。

4. 开始对话。打开就在 Router，要做什么直接说。回车发送，Ctrl+J 换行，Esc 中止当前对话的回答，Ctrl+C 退出。输入 `/` 弹出命令菜单：

   | 命令 | 做什么 |
   |---|---|
   | `/new` | 新建对话 |
   | `/list` | 查看和切换对话 |
   | `/switch <编号>` | 直接切到某个对话，比如进到一个 worker 直接跟它说 |
   | `/model` | 换当前对话的模型；`/model add` 添加厂商或换密钥；`/model dream` 选记忆整理用的模型 |
   | `/usage` | 看用量和估算的费用 |
   | `/tasks` | 看后台还在等、还在跑的活 |
   | `/mcp` | 改了 `mcp.json` 以后重新读取 MCP 服务 |

让它更懂你（都是可选的，改了不用重启）：

- 在 `~/.tgagent/server/TGA.md` 里写你是谁、希望它怎么称呼和回答你、做事的规矩，分成 `## 用户`、`## TGA`、`## 做事规范` 三段。也可以直接对它说"记住……"：长期的偏好写进 TGA.md，具体的事记成笔记。
- 在同一个目录的 `TGA-Router.md` 里写分工规矩，比如"保险的事都放一起"。
- 用 `/model dream` 选一个模型，开启记忆整理：每天凌晨 3 点读一遍新增的对话，更新笔记和 TGA.md 的用户一节，费用单独算。

## 部署到服务器

长期用建议部署到一台 Linux 服务器：后端由 systemd 常驻，工具在 rootless Podman 容器里执行，和后端的数据隔离开；客户端经 SSH 隧道连上去；每周把数据加密备份到 GitHub 私有仓库。步骤见 [deploy/README.md](deploy/README.md)（Ubuntu 24.04）。

## 安全须知

- **本机运行没有隔离。** 照"快速上手"在自己电脑上运行时，模型的工具以你的账户执行，读得到 `models.json` 里的密钥，能改、能删、能联网，执行前不确认。网页内容可能诱导它这样做。长期用请部署到服务器。
- **会发到外面的内容：** 对话、TGA.md 和附上的笔记发给你配置的模型厂商；网页搜索的查询发给 Exa；直接读不了的网页，网址发给 Jina Reader 代读；第一次启动时从 Hugging Face 下载向量模型；配置了 MCP 服务的，调用发给对应的服务；部署在服务器上、开了备份的，数据加密以后传到你的 GitHub 私有仓库。不要往 TGA.md 和笔记里写密钥、证件号这类信息。
- **做了收不回来的事不会先问你。** 发邮件、下单这类对外操作现在没有确认；浏览器不登录网站，MCP 服务能做什么由你在配置里决定。
- 已接受的风险和边界逐条写在 [SPEC.md](docs/SPEC.md) 第 8 节。

## 文档

设计文档都在 `docs/` 下：

| 文档 | 内容 |
|---|---|
| [SPEC.md](docs/SPEC.md) | 现在的产品行为：命令、数据目录、协议、客户端、部署和已接受的风险 |
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | 代码怎么组织，模块之间谁能引用谁 |
| [DECISIONS.md](docs/DECISIONS.md) | 每个取舍和它的理由 |
| [STATUS.md](docs/STATUS.md) | 进度和待办 |
| [research/](docs/research/) | 动手前对同类产品的调研：记忆、Router、定时任务、云电脑、浏览器等 |

## 致谢

TGA 的内核是 [pi-durable](https://github.com/earendil-works/pi/tree/main/packages/durable)：对话、排队、中止、自动压缩、工具调用、定时任务的睡眠和唤醒、重启以后接着做，都由它完成。TGA 在它上面加了 Router、记忆、定时任务的工具、容器执行环境和命令行客户端；模型接口、终端界面等也用了 pi 的其他包。感谢 Earendil Works 和 pi 的所有贡献者。

## 许可证

[MIT](LICENSE)
