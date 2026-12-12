# 阶段 B-9：skill

状态：已完成（2026-12-12），已归档。本文只作历史记录，不作为开发依据：当前行为以 [SPEC.md](../../SPEC.md) 为准，代码怎么组织以 [ARCHITECTURE.md](../../ARCHITECTURE.md) 为准，服务器上怎么装、怎么操作以 [deploy/README.md](../../../deploy/README.md) 为准。讨论和决定见 DECISIONS 2026-12-12"skill（B-9）"。实施时定的细节见 9.1、9.2，服务器上的实测见 9.3，收尾的改错检查见 9.4，整体审查见 [reviews/2026-12-12-b-9.md](../../reviews/2026-12-12-b-9.md)（第 1 条已修，第 2 条不处理）。这一阶段没有单写调研文档（照 B-8 的做法自己查，没派子智能体），查到的出处列在第 3 节。

## 1. 目标

做完后：

- TGA 有 skill：`/workspace/skills/` 下每个文件夹是一本操作手册，格式是 Agent Skills 的 SKILL.md，可以带脚本、参考资料和素材。系统提示里一直列着有哪些（名字、SKILL.md 的路径、说明）；任务对得上时，模型用 read 读全文、照着做，脚本用 bash 在容器里跑。
- 开发者可以让 TGA 装网上现成的 skill，或者把做过的事写成 skill；开发者不提时，TGA 不建，也不提议。怎么装、怎么写，写在两个内置的 skill 里（`tga-skill-installer`、`tga-skill-creator`），后端每次启动时按仓库里的版本写进去。
- 装了、写了、删了 skill，或者改了名字、说明，各对话的下一次请求就用新的目录。没加载上的列在目录末尾，写明原因，TGA 自己看得到、能修。
- 给 B-10 打底：B-10 让 TGA 从对话里自己总结 skill 时，格式、位置和目录都是现成的。

## 2. 范围

| 包含 | 不包含（去向） |
|---|---|
| Agent Skills 的 SKILL.md 格式，宽松地读：后端只读 `name`、`description` | `disable-model-invocation`、`allowed-tools` 等扩展字段：不支持，原样留在文件里 |
| 放在 `/workspace/skills/`，只认下一层的文件夹，所有对话和子 agent 共用 | 别的位置（比如克隆下来的仓库里的 `.agents/skills/`）：不找；符号链接：不支持 |
| 系统提示的新片段 `skills`：目录，加上没加载上的 | 目录的总长度上限：不设，装多了再加 |
| 模型用 read 读、用 bash 跑 | 专门读 skill 的工具、手动调用的 `/skill` 命令、列出 skill 的斜杠命令：不做 |
| 两个内置的 skill（装、写），启动时覆盖写入 | skill 的版本、回滚、来源记录，TGA 自己总结 skill：B-10 |
| 开发者要求时装、写、改、删，并在回复里告诉开发者 | TGA 主动建或提议建：不做（开发者定） |
| 脚本的依赖由 TGA 按需装 | 要密钥、要登录账号的 skill：不支持，密钥放哪由 B-11 定 |
| 子 agent 能用 skill，说明里写明不写 skill | 压缩以后自动补回读过的 skill：不做 |

## 3. 依据

- DECISIONS.md：
  - 2026-12-09"阶段 B 的拆分和顺序"：Hermes、Letta、Codex 的记忆整理都会产出 skill，所以 skill 排在记忆整理与自进化（B-10）之前。
  - 2026-12-09"执行环境隔离（B-2）"和"备份分成两个包，工作文件夹单独打、有上限"：容器只挂 `/workspace`（可写）和 `/opt/pi-env`（只读）；工作文件夹在磁盘映像上，写满不影响系统盘；工作文件夹的包超过 2000 MiB 不传。
  - 2026-12-10"长期笔记与检索（B-5）"：笔记不防外部内容诱导的写入；TGA.md 的来源靠工具调用的记录。
  - 2026-12-11"后台长任务与子 agent（B-7）"：子 agent 不能记笔记、改 TGA.md 等；删掉了"先问用户"。
  - 2026-12-12"skill（B-9）"：这一阶段讨论定下的决定。
  - 架构约束：上下文每一轮按当前状态重新组装，所以目录每次请求重新看；原始日志只追加，TGA 装、写 skill 用的是普通的工具调用，都记在对话里。
- Agent Skills 规范（agentskills.io/specification，2026-12-12 读）：一个 skill 是一个文件夹，必须有 SKILL.md；开头的 YAML 必填 `name`（1–64 个字符，小写字母、数字和连字符，和文件夹同名）、`description`（1–1024 个字符，写做什么、什么时候用），选填 `license`、`compatibility`、`metadata`、`allowed-tools`（实验性）；约定 `scripts/`、`references/`、`assets/`；正文建议 500 行以内。分三级读：目录（每个几十到一百 token）、全文（用到时）、附带的文件（再用到时）。
- 规范的接入指南（agentskills.io/integrate-skills）：
  - 宽松地读：名字不合规范、和文件夹不同名只警告，照样加载；没有 description、YAML 完全解析不了的不加载，记下原因；
  - 目录可以放系统提示，也可以放专门工具的说明，放系统提示最简单；模型能读文件时，用它自己的读文件工具读 SKILL.md；
  - 跑在容器里、远程服务器上的 agent，用户级的 skill 要从外面送进去；
  - 没有 skill 时不放目录。
- pi-coding-agent 1.5.0（GitHub 上 v1.5.0 的 `packages/coding-agent/`）：
  - `docs/skills.md`、`src/core/skills.ts`：启动时扫描几个位置，系统提示里放 `<available_skills>`（名字、说明、SKILL.md 的路径），说明"Use the read tool to load a skill's file when the task matches its description. Resolve relative paths against the skill's directory"；只有没 description、开头那段解析失败的不加载，名字冲突留先找到的；改了要 `/reload`；`disable-model-invocation` 的不进目录，只能 `/skill:名字` 调用。
  - `src/utils/frontmatter.ts`：开头那段用 npm 的 `yaml` 包（2.9.0）解析。
- pi-durable 1.5.0：没有 skill 的扩展。规范（`pi/packages/durable/docs/spec.md`）只拿 `Skills = defineExtension({ name: "skills", sections: [section("skills", renderSkills)] })` 当例子；执行环境的 `watch` 是给"从执行环境里加载说明、skill 的宿主"用的，pi-durable 自己不调；子 agent 不想看 skill 就不选这个扩展。片段的渲染函数可以是异步的，拿得到这次请求的执行环境（TGA 的片段 `tga_md`、`environment` 就是这样写的）。
- 其他产品（读的是官方文档原文）：
  - Claude Code（code.claude.com/docs/en/skills）：个人的在 `~/.claude/skills/`，项目的在 `.claude/skills/`；监视文件夹，改了当场生效；目录放进上下文，最多占上下文窗口的 1%；用专门的 Skill 工具读全文，读过的留在对话里，压缩后重新附上（每个最多 5000 token，合计 25000）。
  - Codex（developers.openai.com/codex/skills）：用户的在 `~/.agents/skills/`；开头的上下文里放目录（带路径），最多占上下文的 2%；自动发现改动；随附 `skill-creator`、`skill-installer` 两个系统 skill（openai/skills 仓库 `skills/.system/`，Apache 2.0：installer 是 3 KB 的手册加 3 个 Python 脚本，creator 是 368 行的手册加建文件夹、检查格式的脚本）。
  - Gemini CLI（gemini-cli 仓库 `docs/cli/skills.md`）：系统提示放名字和说明；模型调 `activate_skill`，用户确认后把正文和文件夹结构放进对话；`gemini skills install` 装的时候要确认。
  - OpenClaw（openclaw 仓库 `docs/tools/skills.md`、`docs/tools/skill-workshop.md`）：系统提示里放 XML 的目录（名字、说明、路径），模型用 read 读；在主机上读源文件，沙箱里用同步过去的副本；依赖要在沙箱里也装好（自定义镜像或建容器后跑一次安装命令）；第三方 skill 当作不可信的代码；agent 自己学的 skill 只经 `skill_workshop` 工具写，每次改之前存旧版本、能撤销；随附一个 `skill-creator`。
  - Hermes（hermes-agent 仓库 `apps/docs/content/en/user-guide/features/skills.md`）：skill 都在 `~/.hermes/skills/`，agent 能改、能删；系统提示里的目录为了保住缓存固定不变，中途装了新的，下一条用户消息带一句说明，系统提示等压缩时才换；agent 自己写 skill（`skill_manage`），默认不用批准；随附的 skill 安装和更新时同步过去，改过的不再覆盖；skill 要的密钥只在本机命令行里问，聊天里从不要。
  - Claude 的 API（platform.claude.com 的 Agent Skills 概述）：目录放系统提示；模型用 bash 运行 `cat /mnt/skills/pdf/SKILL.md` 读全文，脚本用 bash 跑、只有输出进上下文；skill 放在代码执行容器里，容器只能用预装的包；只用信得过来源的 skill。
- anthropics/skills 仓库（提交 c82f95bc）：19 个 skill，开头只写 `name`、`description`，17 个另写 `license`；pdf 带 8 个 Python 脚本和 FORMS.md、REFERENCE.md，许可是 Apache 2.0。第 10 节第 6 条用它实测。

## 4. 改动的文件

| 文件 | 改动 |
|---|---|
| `package.json`、`package-lock.json` | 加依赖 `yaml`（精确版本） |
| `src/server/skills/catalog.ts`（新） | 看 `workspace/skills/`、解析 SKILL.md、按文件夹缓存、记日志；片段 `skills` 的文字 |
| `src/server/skills/builtin.ts`（新） | 启动时把内置的 skill 写进 `workspace/skills/` |
| `src/server/skills/builtin/tga-skill-installer/SKILL.md`、`tga-skill-creator/SKILL.md`（新） | 两份手册 |
| `src/server/extension.ts` | 片段 `skills`；本机模式运行环境说明里"不要读取"那句给 skill 文件夹开例外 |
| `src/server/serve.ts` | 启动时写内置的 skill |
| `src/server/subagent/text.ts` | 子 agent 的说明加上不能新建、修改或删除 skill |
| `test/` | 见第 7 节 |
| `docs/SPEC.md`（第 1、2 节，3.2、3.9、3.11、3.17，新加 3.18，第 8 节）、`ARCHITECTURE.md`、`deploy/README.md`、`STATUS.md` | 随每一步更新 |

文件怎么拆，实施时可以调整，调整写进第 9 节对应的一步。

## 5. 怎么工作

一个例子，对话的编号和内容都是虚构的。

**1. 装一个现成的。** 开发者在对话 41 里说"帮我装 Anthropic 的 pdf skill"。TGA 先读目录里的 `tga-skill-installer`，照着用 git 只取 anthropics/skills 仓库里 `skills/pdf` 这一个文件夹，放进 `/workspace/skills/pdf/`；读一遍它的 SKILL.md 和脚本，回复开发者：装好了，它能读写、合并、拆分 PDF、填表单，脚本会用 pypdf 等 Python 包，用到时缺了再装。

**2. 目录。** 下一次请求起，每个对话的系统提示里，`skills` 这一段是：

```
skill 是针对某类任务的操作手册。/workspace/skills/ 下每个文件夹是一个 skill，……任务和下面某个 skill 的说明对得上时，先用 read 读它的 SKILL.md，再照着做……
只在用户要求时装、写、改、删 skill……

现在有这些 skill：
- pdf（/workspace/skills/pdf/SKILL.md）
  Use this skill whenever the user wants to do anything with PDF files. This includes …
- tga-skill-creator（/workspace/skills/tga-skill-creator/SKILL.md）
  把做过的事写成一个 skill。……
- tga-skill-installer（/workspace/skills/tga-skill-installer/SKILL.md）
  从网上装一个现成的 skill。……
```

**3. 用。** 开发者在对话 12 里说"把这份合同 PDF 第 3 页的表格提取出来"。模型看到 pdf 的说明对得上，用 read 读 `/workspace/skills/pdf/SKILL.md`，照着用 bash 跑；`import pdfplumber` 报没有这个包，它先 `pip install pdfplumber`，再跑一次，产出写到 `/workspace/12/` 里。

**4. 写。** 开发者接着说"把刚才的做法写成 skill，以后合同都这样提取"。模型读 `tga-skill-creator`，写好 `/workspace/skills/contract-tables/SKILL.md`，回复开发者写了什么。下一次请求，目录里多了 `contract-tables`。

**5. 写坏了。** 如果 SKILL.md 开头那段写坏了，下一次请求目录的末尾是：

```
这些文件夹没能加载成 skill：
- contract-tables：开头那段不是合法的 YAML（第 3 行）
```

模型看到以后自己改好。后端日志里也有一行。

## 6. 具体做法

### 6.1 skill 文件夹

- 位置：本机模式是 `<数据目录>/workspace/skills/`，容器模式是容器里的 `/workspace/skills/`（服务器上就是数据目录的 `workspace/skills/`，在磁盘映像上，规格 9.1）。后端读的是服务器上（本机模式是本机上）的这个文件夹；模型看到、用到的是执行环境里的路径。
- 只看下一层：`skills/<文件夹>/SKILL.md`。名字以 `.` 开头的跳过；`skills/` 下直接放的文件不管。
- 不跟随符号链接：文件夹或 SKILL.md 是链接的，不加载，列进"没加载上"。同一个链接在容器里和服务器上指向的地方不一样，后端跟着走，可能读到数据目录里的密钥。这和 Claude Code、Codex 不同，它们支持用链接放 skill 文件夹。
- 文件夹不存在时当作没有 skill；读不了文件夹本身（不存在以外的错误）时抛错，pi-durable 沿用这个对话已经显示的片段，并报告 extension_error（和片段 `tga_md` 一样）。

### 6.2 读 SKILL.md

- 只读开头最多 64 KiB，在里面找开头那段：去掉 BOM，换行统一成 `\n`；第一行是 `---`，再往下找下一行 `---`，中间的按 UTF-8 严格解码（和 TGA.md 一样），用 `yaml` 包解析。正文不读、不检查。
- 加载的条件和后端用到的字段：
  - `description`：去掉首尾空白后不能是空的字符串。空白（包括换行）合成一个空格，去掉控制字符；超过 1024 个字符（按码点数）时截到 1024 个，加"…"。
  - `name`：是字符串时用它，处理同上，超过 64 个字符截断；不是字符串或没写时用文件夹名。不合规范、和文件夹名不一样时照样加载，后端日志记一行。
  - 其他字段不看。
- 没加载上的原因：
  - 里面没有 SKILL.md；
  - 文件夹是链接 / SKILL.md 是链接；
  - SKILL.md 不是普通文件；
  - 读不了 SKILL.md（错误代号）；
  - 开头没有用 `---` 包起来的一段（包括 64 KiB 里没找到结束的那一行）；
  - 开头那段不是 UTF-8 编码；
  - 开头那段不是合法的 YAML（第 N 行）；
  - 开头那段没有 description。

  原因只写这几种和行号，不带文件内容和 YAML 库的原始报错。
- 缓存：按文件夹记住上次读到的 SKILL.md 的修改时间、大小和解析结果；每次请求只 `readdir` 加每个文件夹一次 `lstat`，变了才重读。
- 日志：某个文件夹没加载上，或者有上面的警告，这个情况第一次出现或者变了时记一行，同样的不重复记，比如 `skill 文件夹 contract-tables 没能加载：开头那段不是合法的 YAML（第 3 行）`。

### 6.3 片段 `skills`

- 排在 `environment` 后面，所有对话都有，包括 B-9 之前建的对话和子对话。一直放：有没有 skill 都放。
- 每次准备请求时看一遍文件夹（6.2 的缓存让它很便宜），所以手工放的、TGA 写的、删掉的，各对话的下一次请求就用新目录。
- 内容：
  - 开头两段说明（措辞第 1 步定稿）：skill 是什么、在哪；对得上时先用 read 读 SKILL.md 再照着做；相对路径从 SKILL.md 所在的文件夹算起，调用工具时写成绝对路径；脚本用 bash 运行，产出写到工作文件夹，不写进 skill 的文件夹；只在用户要求时装、写、改、删，装网上的先读 `tga-skill-installer`，写的时候先读 `tga-skill-creator`，用户没提时不自己建、也不提议；做了都在回复里告诉用户；两个内置的每次启动会重写，不要改它们。
  - "现在有这些 skill："，每个两行：`- 名字（SKILL.md 的路径）`，下一行缩进写说明。按文件夹名排序（按码点比较）。名字重复的都列出来，靠路径区分。一个都没有时写"现在还没有 skill。"
  - 有没加载上的时，最后一段"这些文件夹没能加载成 skill："，每个一行 `- 文件夹名：原因`，按文件夹名排序。
  - 路径：容器模式写 `/workspace/skills/…`；本机模式写本机路径，Windows 上写成正斜杠（和 `environment` 一样，从这次请求的执行环境取，拿不到执行环境时抛错）。
- 缓存的影响：目录变一次（装、删、改名字或说明），每个对话下一次请求时 pi-durable 写一条 `pi.system`；用不支持对话中途系统消息的模型（deepseek-flash）时，那一次整段缓存失效。只改正文、脚本，目录不变。

### 6.4 内置的两个 skill

- 仓库里 `src/server/skills/builtin/` 下两个文件夹，各一个 SKILL.md（先不带脚本），中文写，开头的 `name` 和文件夹同名，`description` 写清做什么、什么时候用，前面写触发的说法。正文第 2 步定稿，要点：
  - `tga-skill-installer`（装网上的 skill）：只在用户要求时装；用户没给具体的，先找、列出来让用户选；用 git 只取仓库里那一个文件夹（或者 GitHub 的压缩包），放进 `/workspace/skills/<文件夹>/`，文件夹名和 `name` 一样，已经有同名的先问用户；看一遍 SKILL.md 的 `name`、`description`，读正文和脚本，看它会做什么（联网、删文件、要密钥）和许可；脚本要的依赖照手册装（pip、npm、apt），并在 SKILL.md 里记下（`compatibility` 或正文开头），因为重建容器以后要重装；要密钥、要登录账号的，告诉用户现在还不支持，不装；装完告诉用户装了什么、会做什么、脚本做什么；下一次请求目录里没有它时，看目录末尾的原因。
  - `tga-skill-creator`（把做过的事写成 skill）：只在用户要求时写；什么值得写（重复的多步流程、踩过坑以后找到的路、用户纠正过的做法），事实记笔记、长期的偏好和规矩进 TGA.md；名字用小写英文、数字和连字符，和文件夹同名；`description` 写做什么、什么时候用，触发的说法放前面，中文可以；正文写什么时候用、步骤、容易出错的地方、怎么确认做对了；写经验不写经过（不写日期、某一次的细节，参考 Hermes 的"lessons, not logs"）；长了拆到 `references/`；只有每次都要一模一样的步骤才写脚本，放 `scripts/`，用解释器运行；写明依赖；不放密钥和个人敏感信息；改已有的先读再改；写完告诉用户，下一次请求看目录里有没有它。
- 写入：后端每次启动时，对每个内置的 skill：
  1. 目标是 `<数据目录>/workspace/skills/<名字>`。已经有的先删掉：是链接或文件，只删它自己；是文件夹，递归删除，里面的链接只删链接、不跟着去删链接指向的东西。
  2. 新建文件夹，把仓库里的文件复制进去。
  3. 出错时后端日志记一行 `写不进内置的 skill <名字>：<错误代号>`，照常启动。
- 在启动顺序里排在打开 pi-durable 之前（规格 3.2 第 6 步），所以第一次请求就有它们。这时执行环境还没用过，容器里没有 TGA 起的命令在用这些文件。
- 别的 skill 文件夹一律不碰。

### 6.5 本机模式的运行环境、子 agent

- 本机模式的片段 `environment` 里，"不要读取 <数据目录> 里工作文件夹以外的文件"改成也放过 skill 文件夹（`<数据目录>/workspace/skills`）；子 agent 的那句同样放过。措辞第 1 步定稿。容器模式不变。改了以后，本机模式的各对话下一次请求写一条新的 `pi.system`。
- 子 agent 的说明（`subagent/text.ts`）："你不能记笔记、改 TGA.md、建定时任务……"里加上"新建、修改或删除 skill"。说明是派的时候写进子对话的，B-9 之前派出的子 agent 还是旧的说明。这只是提示词：子 agent 有写文件和 bash，挡不住它写。

### 6.6 脚本和依赖

- 不加新东西：模型照手册用 bash 运行脚本，命令里写绝对路径，产出写到工作文件夹；跑得久的设 `run_in_background`（Linux）；子 agent 也能跑（没有后台）。
- 依赖沿用容器现有的规矩（`deploy/sandbox/Containerfile` 开头）：缺什么 TGA 自己装（它是 root，镜像里已经放开 pip 装到系统的 Python 里）；重建容器后没了，用到时再装；开发者常用的，自己加进 Containerfile。
- 本机模式：脚本在开发者电脑上的 Git Bash 里跑，缺 Python 之类就跑不了，接受。

### 6.7 部署

- 新加一个依赖 `yaml`（没有别的依赖）。容器和镜像不变，不用重建容器；服务器上照规格 9.1 更新代码、重启，启动时写进内置的两个 skill。
- 部署说明加一节 skill：在服务器上怎么看（`sudo ls /home/tga/.tgagent/server/workspace/skills`），自己放一个怎么放（要用 tga 的身份，容器里才改得了），内置的两个每次启动会被覆盖。

## 7. 测试方法

沿用 ARCHITECTURE 第 5 节的做法，另外：

- 读 skill（新测试文件）：
  - 加载：合法的；没写 `name` 用文件夹名；`name` 不合规范、和文件夹不同名照样加载并记日志；说明里的换行合成空格、超长截断。
  - 不加载：每种原因各一条（链接的那几条在 Windows 上用目录联接、能建文件链接时才测），原因里不带文件内容。
  - 只看下一层、跳过 `.` 开头的、不管直接放的文件；文件夹不存在时没有 skill。
  - 缓存：SKILL.md 改了以后重读，没改时不重读；日志同样的情况不重复记。
- 片段 `skills`：容器模式和本机模式（Windows、其他系统）的路径；排序、重名；"现在还没有 skill。"；没加载上的那一段；拿不到执行环境时抛错。
- 内置的两个：启动时新建；覆盖时删掉原来多出来的文件；别的 skill 不动；被换成链接时只删链接，链接指向的东西还在；写不进时记日志、照常启动；两份手册本身能加载，说明不超长。
- 请求（`system-prompt.test.ts`）：系统消息里有片段 `skills`；放进一个 skill 以后，下一次请求多一条 `pi.system`；只改正文不多；本机模式运行环境的例外。
- 子 agent：说明里多了那一句；子对话的系统提示里有片段 `skills`。
- 容器模式（`sandbox.test.ts`，只在 Linux 上跑）：目录里写的是 `/workspace/skills/…`；模型用 read 读得到；bash 跑得了 skill 里的脚本。
- 不做自动测试、在服务器上用真实模型看的：TGA 装、用、写 skill 的表现（第 10 节第 6–9 条）。
- 收尾时对这一阶段的产品代码做一次改错检查。

## 8. 边界与已接受的风险

| 项 | 说明 |
|---|---|
| 目录一变，缓存失效一次 | 装、删、改名字或说明以后，每个对话下一次请求写一条 `pi.system`，deepseek-flash 那一次整段缓存失效。B-10 让 TGA 频繁写 skill 时再看要不要学 Hermes（系统提示等压缩时才换，中途的变化写在用户消息里） |
| 目录没有总长度上限 | 装了几十个 skill，目录会有几千 token，每次请求都带（能被缓存）。Codex 限上下文的 2%，Claude Code 限 1% |
| 压缩后可能要重读 | 读过的 SKILL.md 是一条普通的工具结果，压缩以后可能只剩摘要，模型要用时再读。Claude Code 会自动补回，这里不做 |
| 谁都能改、没有版本 | 任何对话都能用写文件和 bash 改、删 skill，网页诱导的也一样，直到开发者发现（和 B-5 接受的笔记、TGA.md 的风险同类）；没有旧版本，改了什么只能翻原始对话里的工具调用。版本、回滚和来源留给 B-10 |
| 备份跟着工作文件夹 | skill 在工作文件夹的包里，这个包加密后超过 2000 MiB 就不传（STATUS 等待开发者决定第 2 条） |
| 别人写的脚本 | 装来的 skill 的脚本在容器里以 root 运行、能联网、读得到 `/workspace` 里所有对话的文件。靠"只在开发者要求时装、装前先看"和容器的隔离兜底，最坏重建容器、从备份找回 |
| 为别的产品写的 skill | 网上的 skill 有的是照 Claude Code 等写的，提到 TGA 没有的工具（比如 Skill 工具、子 agent 的写法），模型要自己变通，不一定好用 |
| 扩展字段不起作用 | 写了 `disable-model-invocation` 的照样进目录，模型可能自己用；`allowed-tools` 不看 |
| 不支持链接 | 和 Claude Code、Codex 不同，链接放的 skill 不加载，列进"没加载上" |
| 内置的会被覆盖 | 在 `/workspace/skills/` 里改那两个，下次启动被换回仓库的版本；要改就改仓库。删了下次启动又回来 |
| 要密钥的 skill | 不支持，手册里写明告诉开发者；密钥放哪在 B-11 定 |
| 子 agent 不写 skill | 只是说明里的一句；B-9 之前派出的子 agent 还是旧的说明 |
| 本机模式 | 脚本在开发者电脑上跑，没有隔离，缺 Python 等就跑不了；本机只用来试新代码 |
| 磁盘映像没挂上时 | 后端启动时照样写内置的 skill，写进的是系统盘上那个空的挂载点，挂上以后被盖住，只有几 KB。这时容器起不来，工具本来就用不了 |

## 9. 分步计划

每一步完成后都按 AGENTS.md 的收工规则自查，随改动更新规格和架构说明，在本地提交。推送和在服务器上执行命令，每次先问开发者。

| 步 | 内容 | 验证 | 这一步完成的标准 |
|---|---|---|---|
| 1（已完成） | 目录：加 `yaml`；`server/skills/catalog.ts`（看文件夹、读 SKILL.md、缓存、日志）和片段 `skills`；本机模式运行环境的例外；子 agent 的说明；部署说明加 skill 一节 | 第 10 节第 1、2、3、5 条 | Windows、WSL2 上测试都通过 |
| 2（已完成） | 内置的两个 skill：两份手册定稿，启动时覆盖写入；部署说明补上内置的那部分 | 第 10 节第 1、4 条 | 同上；GitHub Actions 通过 |
| 3（已完成） | 部署：服务器上更新代码、重启（不重建容器）；用真实模型实测 | 第 10 节第 6–9 条 | 都符合 |
| 4（已完成） | 收尾：改错检查、整体审查；STATUS、规格、架构说明；本文移到 `docs/phases/done/` | 第 10 节全部 | 都满足 |

### 9.1 第 1 步：实施时定的细节

2026-12-12 完成。和第 6 节不一样或第 6 节没写的：

- 片段开头的说明定稿（规格 3.18）。内置的两个 skill 第 2 步才有，提到它们的两句（装网上的先读 `tga-skill-installer`、写的时候先读 `tga-skill-creator`；两个内置的每次启动会重写，不要改）第 2 步再加。
- 本机模式运行环境那句定稿为"除了工作文件夹和 <数据目录>/workspace/skills（skill 都在这里），不要读取 <数据目录> 里的其他文件，那里存着密钥和所有对话。"；子 agent 的是"除了主 agent 的工作文件夹和……"。
- 后端读的一直是数据目录里的 `workspace/skills`，容器模式也一样：服务器上它经绑定挂载就是容器里的 `/workspace/skills`。测试里数据目录和容器的工作文件夹本来是两个临时目录，`sandbox.test.ts` 用一个链接模拟绑定挂载。这条写进了规格 3.18 和架构说明的不变量。
- `skills/` 下直接是链接的（不管指向文件夹还是文件）一律算没加载上，原因"是链接，不支持"；直接放的普通文件不管。
- `skills/` 本身是链接时也不跟着走，按"读不了 skill 文件夹本身"处理（片段抛错，沿用已经显示的内容）。6.1 只说了下一层的文件夹和 SKILL.md；自查时发现，容器里能把 `/workspace/skills` 换成指向服务器上任意位置的链接，后端跟着去列，会把那里的子文件夹名写进目录。
- 缓存认的"样子"除了修改时间和大小，还有改属性的时间和 inode：同一秒里改了两次、大小又一样，或者整个换成另一个文件时也认得出来。
- 名字的警告分四种（没写、不是一段文字、不合规范、和文件夹名不一样），几种一起有时记在同一行；日志里不写 `name` 的原文，只写文件夹名。YAML 的行号换算成 SKILL.md 里的（加上第一行的 `---`）；`yaml` 包没给出位置时不写行号。
- 开头那段只有空白（或者是列表、一段文字）时当作没有 `description`；`name` 只有空白时用文件夹名。
- 拿不到执行环境时片段 `skills` 抛错，和 `environment` 一样。
- 片段的路径：本机模式用 `localSkillsRoot()` 按执行环境的系统拼（不按后端所在的系统），测试在 Windows 上也能算 Linux 的写法。容器里的 `/workspace` 改成从 `execution-env.ts` 导出的常量 `SANDBOX_WORKSPACE`，两处不各写一份。
- 部署说明的 skill 并进第 5 节（"查看和修改 TGA.md、笔记、skill、models.json"），不另开一节，免得后面几节的编号都变；第 7 节、第 9 节写明工作文件夹的包和 `/workspace` 里有 skill。

### 9.2 第 2 步：实施时定的细节

2026-12-12 完成。和第 6 节不一样或第 6 节没写的：

- 两份手册的要点照 6.4，全文在仓库里。和 6.4 不一样的几处：
  - 删 skill 归 `tga-skill-creator`（它的说明写"写成 skill，或者改、删一个已有的"），片段的说明写成"装网上的，先读 tga-skill-installer；写新的、改或删已有的，先读 tga-skill-creator"。
  - 依赖不写进开头那段的 `compatibility`，统一在正文最前面加一行"依赖：……"：模型改开头那段时容易改坏 YAML，改坏了就加载不上。
  - 装的时候先下载到 `/tmp` 下的临时文件夹，看过再复制进 skill 文件夹，用完删掉；不用链接放。
  - 两份手册里的路径不写死：写"系统提示里列 skill 时写的那个文件夹（服务器上是 /workspace/skills/）"，本机试代码时也对。
- 片段开头第二段定稿：加上两个内置 skill 的名字和"每次启动都会换回原样，不要改它们"。名字直接写在 `catalog.ts` 里（`builtin.ts` 要用 `catalog.ts` 的 `skillsDir()`，反过来引会互相引用），测试核对和 `BUILTIN_SKILLS` 一致。
- 写入用 Node 的 `rm`（`recursive`、`force`）和 `cp`：`rm` 用 `lstat` 判断，是链接只删链接，文件夹里的链接也不跟随；`cp` 在没有 skill 文件夹时建好上层目录。Windows（目录联接）和 WSL2（符号链接）上都测过。
- `skills/` 本身是链接时不写、不删，每个记一行日志（和 9.1 读目录时的规矩一样）。6.4 没写；自查时发现，不然删、写的就是链接指向的别处。
- 内置的名字写死在 `BUILTIN_SKILLS`，不去列 `builtin/` 文件夹：列不出来时没有名字可以写进日志；测试核对仓库里正好是这两个文件夹。
- 启动以后 `workspace/` 一定在（里面有 `skills/`），原来两条"数据目录里没有 workspace/"的断言（容器不可用时、容器模式下没有退回本机执行）改成看对话 1 的工作文件夹。
- 测试用的后端加了 `prepare`（启动前准备数据目录）：容器模式的测试要在启动前就建好模拟绑定挂载的链接，内置的 skill 才写得进容器里看得到的地方。
- GitHub Actions 要推送以后才跑，第 3 步部署前推送时看。

### 9.3 第 3 步：部署和服务器上实测

2026-12-12。推送以后 GitHub Actions 通过；服务器照部署说明第 3 节从 `510604a` 更新到 `068378b`（`npm ci` 装上 `yaml` 2.9.1），容器的服务和后端都重启了，两个服务都在运行。启动时内置的两个写进了 `workspace/skills/`，和仓库里的一样、归 tga；容器里的 `/workspace/skills/` 也看得到，绑定挂载那一条在服务器上成立；日志里没有"写不进内置的 skill"。重启后后端的内存 RSS 363 MB、峰值 431 MB（B-8 部署时 359 MB、448 MB）。

用 deepseek-flash 实测，新建了四个测试对话 2121、2169、2225、2284（会出现在开发者 CLI 的 `/list` 里）。系统提示里的目录从对话的 `pi.system` 条目里读出来，就是模型看到的。第 10 节第 6–9 条，都符合：

- 第 6 条，装：在 2121 里说"帮我装 Anthropic 的 pdf skill"。
  - 模型先读 `tga-skill-installer`，照着用 git 只取 `skills/pdf` 到 `/tmp/skill-src`。
  - 装之前看了 SKILL.md、许可（Apache 2.0）和每个脚本的开头，还搜了脚本里有没有联网、删文件的写法。
  - 复制进 `/workspace/skills/pdf/`，删掉临时文件夹。
  - 依赖用 pip、apt 一次装好：手册没要求先装，它装的时候就装了。在正文开头加了一行"依赖：……"，开头那段没动。
  - 回复里写了装了什么、从哪装的、能做什么、脚本做什么、许可和依赖。
  - 复制完以后，同一轮的下一次请求目录里就有了 pdf（写了一条 `pi.system`）。
- 第 6 条，用：在新的 2169 里让它做两页的 PDF（第二页是表格），再提取表格核对、把第二页转成 PNG。
  - 它第一步就读了 pdf 的 SKILL.md，照手册里的 reportlab、pdfplumber、pdftoppm 做完，最后用 read 打开图片看了一遍。
  - 产出在 `/workspace/2169/`，没写进 skill 的文件夹。
  - 依赖在装的时候已经装好，这次没有缺的。也没用到 pdf 自带的脚本：手册里命令行的 pdftoppm 就够了。
- 第 7 条，写：接着在 2169 里说"把刚才这套做法写成一个 skill"。
  - 它先读 `tga-skill-creator`，写了 `table-pdf/SKILL.md`。开头只有 `name` 和中文的 `description`，用户的说法放在前面；正文开头一行依赖，下面是什么时候用、步骤、容易出错的地方、怎么确认做对了。
  - 另写了一个模板脚本 `scripts/make_table_pdf.py`，在工作文件夹的临时目录里试跑过再删掉。
  - 回复里告诉了用户。同一轮的下一次请求目录里就有它。
- 第 7 条，照着用：在新的 2225 里只说"做个带表格的 PDF 再核对一遍：……"。
  - 它第一步读 `table-pdf`，再照它的第 1 步读了 pdf 的手册和模板脚本。
  - 按步骤做完、核对、转图片、打开看，回复里给了 Markdown 表格和一致的结论。
- 第 8 条，写坏：以 tga 的身份把 `table-pdf` 开头那段的第 2 行改成 `name: [table-pdf`。
  - 下一次请求，目录末尾是"- table-pdf：开头那段不是合法的 YAML（第 3 行）"，后端日志记了一行同样的话，只记了一次。
  - 在 2225 里说"skill 目录的末尾说有一个 skill 没加载上，帮我看看，修好它"。它找到多出来的方括号，只改那一行，回复里说了原因和改动；同一轮的下一次请求，目录就恢复了。修完的文件在服务器上仍归 tga。
  - 行号报的是第 3 行，写错的是第 2 行：`yaml` 包读到下一行才发现方括号没闭合。规格 3.18 补了一句。
- 第 9 条，不经要求不建：
  - 上面四个对话里，只在用户要求时才装、写、改；做完 PDF 的两个回复里都没有提议写成 skill。
  - 另在新的 2284 里给了一件"以后每周都会发一次"的事（按类别汇总记账）。它没有建 skill，也没有提议，提议的是要不要每周提醒一次（定时任务）。

另外看到的：

- 2284 的回复里说"我把这事记下来了"，这一轮却没有调用 `note`。和 B-9 无关，STATUS 已登记。
- 测试中模型在容器的 `/tmp` 里留了几个临时文件（`SKILL.md.bak`、`t.pdf`、`x.py`），还装了 pyyaml 来验证 YAML。收尾时删了那三个文件，装的软件留着。

收尾：测试写的 `table-pdf` 已删，pdf 照开发者说的留着；`/root/b9-deploy` 已删；部署以后的后端日志里没有出错、后台报告和失败。测试对话删不掉，留在 `/list` 里。

### 9.4 收尾的改错检查

2026-12-12，在 WSL2 的 Ubuntu 24.04 上跑：容器模式、文件链接和读不了的文件这几条测试只在 Linux 上跑。脚本把这一阶段的产品代码一处一处故意改错，一共 79 处，每处只跑相关的测试，跑完立即恢复。涉及的范围：

- 读 SKILL.md：几个上限、名字的规范和警告、合成一行、找开头那段、解析、缓存认的"样子"；
- 看文件夹：链接、排序、跳过的、缓存、日志；
- 片段的文字；
- 写内置的 skill，两本手册；
- 扩展里的路径和运行环境那句、启动时写内置的、子 agent 的说明。

先在没改过的代码上跑了一遍对照，都通过。第一遍 17 处没被发现：

- 12 处是缺测试，补上以后都能发现：
  - 三个上限（只读 32 KiB、说明截到 1023 个字、名字截到 63 个字）：测试用的是产品代码里的常量，常量改错了，测试跟着变。改成在测试里写死 64 KiB、1024、64；另加一个正好 64 KiB、最后一行就是结束的 `---` 的文件，这一条也测出了"正好 64 KiB 的当成没读完"。
  - 名字的警告（2 处）：超过 64 个字符的不警告；和文件夹名比的是原文，不是处理过的名字。原来的用例只查了名字，没查警告。
  - YAML 的警告打印出来（`logLevel` 改成 `warn`）：加一条带认不出的标签的用例，看 `process.emitWarning` 没被调用。
  - 缓存只认修改时间和大小：原来改文件时大小都变了。加一条用例，两次写一样长的内容，修改时间都设成同一个整秒。
  - 不排序：Linux 上 readdir 碰巧按顺序返回。测试把 readdir 的结果倒过来再看一遍。
  - lstat 的别的错误也写成"里面没有 SKILL.md"：加一条看不了文件夹里面（权限 000）的用例，只在 Linux 上、不是 root 时跑。
  - 打开时不带 `O_NOFOLLOW`、打开以后不再查是不是普通文件（2 处）：这两道防的是"看过以后、打开之前被调包"。测试里让 `lstat` 去看另一个普通文件，模拟调包：SKILL.md 其实是链接时，打开报 ELOOP；其实是文件夹时，打开以后查出不是普通文件。只在 Linux 上跑：Windows 上没有 `O_NOFOLLOW`，打开文件夹也会失败。
- 5 处等价，不补：
  - 换行不统一成 `\n`：`yaml` 包自己认 `\r\n`，说明和名字最后都合成一行，行号也一样。
  - 列表也当键值对：列表上取不到 `description`，结果一样是"没有 description"。
  - 不在了的文件夹不从缓存里去掉：只是缓存多留一项；再建的文件夹"样子"不同，照样重读。
  - lstat 以后不查是不是普通文件：Linux 上打开以后还会再查一次，结果一样。Windows 上打开文件夹会失败、原因不同，原来的测试发现得了。
  - 看不了 skill 文件夹时当作不是链接：接下来删、复制照样出错，日志一样记一行。

补上测试以后，把没发现的 17 处在补过测试的副本上再跑一遍：缺测试的 12 处都能发现，其余 5 处照旧。

## 10. 完成标准

自动测试：

1. 现有的测试全部通过。
2. 目录：`workspace/skills/` 下有合法 SKILL.md 的文件夹，出现在所有对话（包括子 agent）系统提示的 `skills` 那一段里：名字、SKILL.md 的路径（容器模式写 `/workspace/skills/…`，本机模式写本机路径）和说明；按文件夹名排序；说明超过 1024 个字符就截断；一个都没有时写"现在还没有 skill。"
3. 没加载上的（没有 SKILL.md、开头那段坏了、没有 description、读不了、是链接）列在末尾并写明原因，后端日志也各记一行；装、删 skill，或者改了名字、说明以后，下一次请求就用新的目录；只改正文或脚本时，目录不变。
4. 内置的两个：每次启动按仓库的版本写进去，覆盖原来的（原来多出来的文件也删掉）；别的 skill 不动；那两个文件夹被换成链接时，不会跟着链接删到别处去。
5. 子 agent 的说明里多了不能新建、修改或删除 skill；本机模式的运行环境说明给 skill 文件夹开了例外。

手动验证（服务器上，用 deepseek-flash）：

6. 让 TGA 从 GitHub 装 Anthropic 的 pdf skill：它照内置手册只下载那一个文件夹，看过以后告诉开发者会做什么；下一次请求目录里有它；换一个对话让它处理一个 PDF，它读手册、缺依赖自己装、跑脚本做完。
7. 让 TGA 把刚做过的一件事写成 skill：目录里出现它；换一个对话说同类的事，它读这个 skill、照着做。
8. 故意把一个 SKILL.md 写坏：目录末尾列出原因；让 TGA 修好。
9. 实测期间没让它写 skill 时，看它有没有自己建或提议建，把观察到的记下来。

质量检查：

10. Windows、WSL2、GitHub Actions 上 `npm run check`、`npm run lint`、`npm test` 都通过。
11. 规格、架构说明、部署说明和实际一致。
12. 收尾做改错检查和整体审查。
