# agent 的浏览器调研：操作方式、运行环境、查看和接管、登录、对外操作和确认

调研目的：开始 B-4（浏览器）之前，了解成熟的 agent 产品和开源项目怎么给 agent 配浏览器：agent 怎么操作它、它在哪里运行、用户怎么看到和接管、登录状态怎么保存、发邮件和付款这类对外操作走浏览器还是走接口、这类操作怎么确认。本文只记录事实，不包含 TGA 的设计决定；涉及 TGA 的内容集中在第 9 节，只列问题。

范围：

- 操作方式和工具：Anthropic 的 computer use 和浏览器工具集、Claude in Chrome、OpenAI、Google、Manus、Perplexity、Meta Muse、xAI Grok Bot、OpenClaw、Hermes Agent；开源的 Playwright MCP、Playwright CLI、agent-browser、Chrome DevTools MCP、browser-use、Stagehand；pi 生态的浏览器扩展；国内模型操作图形界面的能力。
- 运行环境：Playwright、Puppeteer、Chromium 官方对容器的说明，Chromium 的沙箱，内存，浏览器的来源和更新。
- 查看和接管：远程桌面、CDP 投屏、`chrome://inspect`、WebRTC 几类方案，各产品的接管流程。
- 登录和对外操作：密码不经过模型的做法，登录状态的保存和清除，邮件、付款、发帖的接口。
- 确认：各产品的审批模式、批准的粒度、核对方式、没人看着时的处理、界面，agent 框架里"停下来等批准"的机制。
- 本地核实：pi-durable 1.5.0 的 `beforeTool`、任务状态、收件箱，pi-mcp 1.5.0 的 elicitation。

方法：6 个子智能体分头读官方文档、官方仓库和帮助中心；官方没说的才用二手资料（媒体报道、署名分析、第三方实测），标"二手"；根据间接证据得出的标"推断"；只看到搜索摘要、没读到正文的标"摘要"。npm、PyPI 的版本号是 2026-12-10 查注册表得到的。官方文档大多不标日期，没写日期的都是 2026-12-10 读到的版本。几个子智能体的网页搜索额度在调研后段用完，有几项没能核实，在原处注明。pi-durable 的部分读的是本地的 1.5.0 源码和装好的包。调研时间 2026-12-10。

> 状态：初稿，待开发者审阅。

---

## 1. 速览

1. **操作方式：主流是"按网页结构为主、截图兜底"。** 把页面的可访问性树压成带编号的文字交给模型，模型回传编号去点、去填；canvas、跨域 iframe 这类结构里没有的内容，才看截图点坐标（Anthropic 的浏览器工具集、agent-browser、OpenClaw）。按结构操作只要文字模型；看截图要多模态模型，各家的坐标约定不同。NeurIPS 2026 的一项对照实验里，把元素编号换成坐标，成功率降 0.15 到 0.28（2.1 节）。
2. **现成工具很多，分三种形态**：MCP 服务（Playwright MCP、Chrome DevTools MCP）、让 agent 经 bash 调用的命令行（Playwright CLI、agent-browser）、程序库（Stagehand、browser-use）。一项二手实测里，MCP 和命令行的 token 只差约 6%。pi 官方没有浏览器工具，社区有几个给 pi-coding-agent 写的扩展（2.5、2.6 节）。
3. **浏览器自带的沙箱，实际几乎都关着。** Chromium 以 root 运行必须加 `--no-sandbox`。Chromium 官方说上公开网络时不该关，但 Playwright 默认就加，OpenClaw、Browserless、browser-use 的容器也都关着（3.2、3.8 节）。
4. **内存是硬约束。** 没有和 TGA 条件相同的实测。二手数据里，10 个重型标签页约 1.8 到 2 GB；开着界面再加远程桌面，Hermes 给的规划值是每个屏幕 1.1 到 1.5 GB（3.4 节）。
5. **查看和接管分两类技术**：远程桌面（Xvfb 加 VNC、noVNC），看得到整个屏幕，但浏览器要开着界面；CDP 投屏，只看得到网页内容，无界面也行。中文输入法是普遍的问题，粘贴是共同的兜底。只有终端时，OpenClaw、Hermes 都是经 SSH 端口转发、在本机浏览器里打开页面（第 4 节）。
6. **登录一律交给用户。** 要么用户接管后自己输入，要么用私密表单、密码管理器代填，模型看不到密码。登录状态存在浏览器的配置文件夹里；多家官方说过，同一台电脑上的代码读得到 cookie（第 5 节）。
7. **有接口时，主流优先走接口。** ChatGPT 的云浏览器、Grok Bot 的官方文档都这么写；Google 会拦受自动化控制的浏览器登录。没有接口的平台（小红书、知乎等）只能靠浏览器（第 6 节）。
8. **确认：批的是"计划"或"有范围的能力"，核对靠规则匹配或审查模型。** 浏览器里的"点发送""点支付"怎么认出来，各家组合三样：模型自己判断、站点或页面规则、单独的分类器，没有一家公开判定方法。没人看着时的做法有：停在调用中间等批准、超时算拒绝、存草稿等人发送（第 7 节）。
9. **pi-durable 1.5.0 能在调用前拦下，没有"挂起一次调用、等外部批准"的现成机制。** 现成的"停下来等人回来"只有计划模式示例：工具让这次回答结束，用户回来后发新消息接着做（第 8 节）。

---

## 2. agent 怎么操作浏览器

### 2.1 三类方式

- **按网页结构**：
  - 把页面的可访问性树压成缩进文本，每个可操作的节点带一个编号，比如 Playwright MCP 的 `- textbox "What needs to be done?" [ref=e5]`。模型回传编号，执行端把编号映射回元素，经 CDP 或 Playwright 点击、填写。页面变了编号就失效，报错让模型重新取快照（[官方](https://playwright.dev/mcp/snapshots)）。
  - 只要文字模型：Playwright MCP 的文档明说快照不需要视觉模型（同上）。
  - Anthropic 的 `read_page` 返回 `link "Getting started" [ref_2]` 这样的文本，默认深度 15，最多 50,000 字符；文档说读一次树通常比一张截图省输入 token（[官方](https://platform.claude.com/docs/en/agents-and-tools/tool-use/browser-use-tool)）。
  - 不灵的地方：canvas、嵌入的视频或远程桌面、虚拟化的长列表、跨域 iframe，常常没有可用的节点，只能退回截图（Anthropic，同上）。agent-browser 会展开 iframe（最多 4 层），拒绝可访问性访问的跨域 iframe 会被省略（[官方](https://agent-browser.dev/snapshots)）。
- **看截图点坐标**：
  - 每一步给模型一张截图，模型输出动作和坐标，执行端用鼠标键盘做完再截图。
  - Anthropic 的 `computer_toolset_20260801` 有 17 个动作（截图、放大、点击、拖拽、滚动、输入、按键等）；网页任务推荐 1280×800 或 1366×768；每张截图约 1,000 到 1,800 输入 token。文档列的局限：下拉框、滚动条难操作，模型可能不核实就当作成功（[官方](https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool)）。
  - OpenAI 的 computer 工具有点击、拖拽、滚动、按键、输入、等待、截图。官方给了三种接法：内置的 computer 循环、自定义工具、让模型写 Playwright 代码执行（[官方](https://developers.openai.com/api/docs/guides/tools-computer-use)）。
  - Gemini 的 `computer_use` 输入截图、输出动作，坐标按 0 到 999 归一化；每个动作带 `safety_decision`，值为 `require_confirmation` 时要问用户（[官方](https://aistudio.google.com/docs/computer-use)）。
- **混合**：
  - 起源是 Set-of-Mark（2023）：在截图上给元素叠编号，让多模态模型按编号回答（[论文](https://arxiv.org/abs/2310.11441)）；WebVoyager 也这样做（[论文](https://arxiv.org/abs/2401.13919)）。
  - 现在的主流：Anthropic 的浏览器工具集同时接受编号和坐标，有可用的可访问性树时优先用编号（官方，同上）；agent-browser 的 `screenshot --annotate`、OpenClaw 的 `snapshot --labels` 在截图上叠编号（官方）。
  - NeurIPS 2026 的对照实验（Sonnet 4.6 和 Qwen3-VL-235B，75 个任务）：把编号换成像素坐标，成功率降 0.147 和 0.280；整棵可访问性树删掉只降 0.080 和 0.040；一个任务开局就要 143k 输入 token（[会议页](https://neurips.cc/virtual/2026/158008)，摘要）。
- **token 开销**：没找到权威的"每页多少 token"。同一个 agent-browser，在极简的循环里约 2.7k token/步，放进 Claude Code 里约 35k/步，外层框架占大头（[二手](https://github.com/nsosio/web-agent-bench)）。同一个购物任务，Playwright MCP 和 Playwright CLI 的上下文只差约 6%（[二手 Checkly 2026-07-30](https://www.checklyhq.com/blog/mcp-vs-cli-token-efficiency/)）。

### 2.2 评测

各榜的评判方式、框架不同，数字不能直接比。

- WebVoyager（15 个网站、643 个任务）：2024 年原文的成功率 59.1%（[论文](https://arxiv.org/abs/2401.13919)）。
- Online-Mind2Web 论文（2025）认为 WebVoyager 上"接近 90%"的说法过于乐观；人工评测 Operator 61.3%、Browser Use 30.0%（[论文](https://arxiv.org/abs/2504.01382)）。
- 同一基准的 Steel 榜（2026-12-05）多是厂商自报，从 66.7% 到 97.0%（[二手](https://leaderboard.steel.dev/leaderboards/online-mind2web)）；普林斯顿 HAL 独立跑出的 GPT-5 medium 只有 42.33（[二手，摘要](https://hal.cs.princeton.edu/online_mind2web)）。

### 2.3 对模型的要求

- 按结构操作只要文字模型。Hermes 让纯文字模型走文本接口，截图另外交给一个看图的工具分析（[官方](https://hermesagent.com/docs/user-guide/features/browser)）。
- 看截图要多模态模型，还要会输出坐标。国内：
  - 阿里：Qwen3-VL（开源，Apache-2.0）的 README 写明能操作电脑和手机界面，带 computer use 示例（[官方](https://github.com/QwenLM/Qwen3-VL)）。百炼的 GUI-Plus 输入截图、输出 `computer_use` 调用，OpenAI 兼容接口，只在北京地域，输入 1.5 元、输出 4.5 元每百万 token（[官方](https://help.aliyun.com/zh/model-studio/gui-automation)）。
  - 智谱：GLM-4.5V、GLM-4.6V 的仓库有电脑、手机、网页的图形界面 agent 示例，仓库 2026-09-02 起不再维护（[官方](https://github.com/zai-org/glm-v)）。
  - 字节：UI-TARS-2（2025-09）的 Online-Mind2Web 是 88.2（摘要）；Seed2.1 面向通用的 computer use，火山方舟上叫 Doubao-Seed-2.1（摘要）。
  - Kimi K2.5 是多模态的，OSWorld-Verified 63.3（二手）。
  - DeepSeek：flash 能输入图片（摘要），没见到官方关于操作图形界面的说法。
- 坐标约定各家不同（0 到 999、0 到 1000、像素），执行端要按模型换算（推断）。

### 2.4 主流产品

- **Anthropic 的浏览器工具集 `browser_toolset_20260801`**：默认 27 个工具，另有 4 个默认关闭（执行 JavaScript、上传文件、读控制台、读网络请求）；在客户端执行，Anthropic 那边不跑浏览器；结果带标签页和下载的事件；工具定义本身约 6,600 token（[官方](https://platform.claude.com/docs/en/agents-and-tools/tool-use/browser-use-tool)）。
- **Claude in Chrome**：工具有 `read_page`（可访问性树）、`find`（用自然语言找元素）、`computer`（截图、点击等）、`form_input`、`navigate`、`get_page_text`、标签页、上传等（[二手 gist，2026-03，扩展 v1.0.56](https://gist.github.com/sshh12/e352c053627ccbe1636781f73d6d715b)）。
- **Claude Code 的 Chrome 集成**：经 Chrome 扩展连本机用户已登录、看得见的 Chrome，遇到登录页或验证码就暂停，交给人（[官方](https://code.claude.com/docs/en/chrome)）。
- **OpenAI**：Operator（2025-01）靠截图加鼠标键盘，后来并入 ChatGPT agent（[官方](https://openai.com/index/introducing-operator/)）。ChatGPT Work 经"单独托管的 Chrome 服务"操作浏览器，持久的配置保留登录；机房 IP 会被部分网站拒绝，例如 Amazon 美国站（[二手 Latent Space](https://latent.space/p/unpacking-chatgpt-work)）。具体工具没有公开。
- **Google**：Gemini 3.x 起模型内置 computer_use 工具（官方）；Project Mariner 2026-05 关闭、并入 Gemini Agent（二手）。
- **Manus、Perplexity Comet、Meta Muse、Grok Bot**：操作方式没有公开。Grok Bot 有插件就走插件，没有才操作浏览器（摘要）。
- **OpenClaw 的 browser 工具**（[官方](https://docs.openclaw.ai/tools/browser)、[官方](https://docs.openclaw.ai/tools/browser-control.md)）：
  - 一个工具，多个动作：开关浏览器、标签页、打开、快照、截图、跳转、`act`（点击、输入等）、网络请求、错误、读文字、模拟设备。
  - 快照有三种格式，都带编号；`navigate` 直接返回精简的可交互元素快照；`--labels` 在截图上叠编号；有上传、下载、对话框、等待加载。
  - 底层经 CDP 连 Chromium，高级动作由 Playwright 在 CDP 之上完成。
  - 两种配置：agent 专用的独立配置，或经 Chrome DevTools MCP 连用户已登录的 Chrome；也能连远程的浏览器服务（Browserless、Browserbase）；有"Take control"让人接管。
- **Hermes Agent**（[官方](https://hermesagent.com/docs/user-guide/features/browser)）：
  - 现在的主工具 `browser_exec` 让模型写 Python，预置跳转、读页面、执行 JS、填表、按坐标点击、截图、发 CDP 命令等函数；另有处理对话框、填已保存的登录信息的工具。
  - 默认是本地无头的 Chromium，每次用一次性的配置；设 `browser.user_data_dir` 保留登录；也可以用云端的浏览器服务，或经 CDP 连已有的浏览器。
  - 早期版本的工具是 `browser_navigate`、`browser_snapshot` 等，底层用 agent-browser（[二手，镜像](https://huggingface.co/spaces/lenson78/hermes/blob/main/tools/browser_tool.py)）。

### 2.5 开源工具

| 工具 | 形态 | 版本（日期）、许可、维护方 | 浏览器 | 保留登录 | 连已有的浏览器 |
|---|---|---|---|---|---|
| Playwright MCP | MCP 服务（Node） | 0.0.86（2026-11-18），Apache-2.0，微软 | Playwright 的浏览器，默认有界面 | 默认持久配置，同一时间只能一个实例用；也可以预载 storage state | `--cdp-endpoint` |
| Playwright CLI | 经 bash 调用的命令行（Node 20+） | 0.1.25（2026-11-18），Apache-2.0，微软 | 同上，默认无头 | `--persistent`、`--profile`、`state-save/load` | `attach --cdp` |
| agent-browser | 命令行（Rust）加后台常驻进程 | 0.45.0（2026-11-25），Apache-2.0，Vercel Labs | 首次运行下载 Chrome for Testing，也可选别的引擎 | `--profile`、`state save/load` | `connect`、`--cdp` |
| Chrome DevTools MCP | MCP 服务，附带命令行 | 1.16.0（2026-12-09），Apache-2.0，Chrome DevTools 团队 | 要求装 Chrome 稳定版或 Chrome for Testing | 默认固定的用户目录；`--isolated` 用临时目录 | `--browserUrl`、`--wsEndpoint` |
| browser-use | Python 库，也能作 MCP | 1.0.12（2026-12-08），MIT | 本地 Chromium，或它家的云浏览器 | `user_data_dir` | `cdp_url` |
| Stagehand | TS、Python、Go 库 | 4.5.0（2026-11-25），MIT，Browserbase | 本地要装 Chrome | `userDataDir` | 没查 |

- Playwright MCP（[官方](https://github.com/microsoft/playwright-mcp)）：主要工具有 `browser_snapshot`、`browser_click`、`browser_type`、`browser_fill_form`、`browser_file_upload`、`browser_take_screenshot`、`browser_tabs`、`browser_wait_for`（最长 30 秒）、`browser_handle_dialog`、`browser_evaluate`；没有专门的下载工具；`--caps vision` 加上按坐标操作的工具。快照写到文件、只返回路径（二手 Checkly，同上）。官方明说它"不是安全边界"。
- Playwright CLI（[官方](https://github.com/microsoft/playwright-cli)）：命令有 `open`、`snapshot`、`click e15`、`type`、`screenshot`、`tab-*`、`upload`、`install-browser`；跳转类命令只输出页面信息和快照文件的路径。
- agent-browser（[官方](https://github.com/vercel-labs/agent-browser)、[命令](https://agent-browser.dev/commands)）：快照的编号形如 `@e1`，文本输出比 JSON 省 token；有带编号的截图、整页截图、标签页、上传、下载，可以等加载完成、等某段文字或某个网址出现，可以设代理；后台进程闲置 1 小时退出。
- Chrome DevTools MCP（[官方](https://github.com/ChromeDevTools/chrome-devtools-mcp)）：快照用 uid 编号；有点击、填表、拖拽、上传、等文字、截图、执行脚本，以及网络和性能分析；没有下载工具；`--slim` 只留 3 个工具；默认开启使用统计。
- browser-use（[官方](https://github.com/browser-use/browser-use)）：现版让模型在一个持久的 Python 环境里写代码操作浏览器；支持 OpenAI 兼容的接口地址；默认用它家的云浏览器和模型。它的 README 里有写给 AI 的指令，子智能体没有照做。
- Stagehand（[官方](https://github.com/browserbase/stagehand)）：`act`、`extract`、`observe` 三个自然语言操作；托管的 MCP 服务要 Browserbase 的密钥。
- 内存：几个工具的官方文档都没给数字，二手数据见 3.4 节。

### 2.6 pi 生态

- pi 官方没有浏览器工具：pi-coding-agent 1.9.0（2026-12-09）的 README 没提（[官方](https://unpkg.com/@earendil-works/pi-coding-agent@1.9.0/README.md)）；本地 pi 克隆的各个包里也没有浏览器自动化。
- 社区有几个 pi-coding-agent 的扩展（npm 上的元数据）：
  - pi-agent-browser-native（0.9.67，2026-12-10，MIT）：把参数原样转给 `agent-browser --json`；所有会话共用一个持久的无头浏览器，每个会话一个标签页；截图作为图片附上，大的输出截断后存文件，遮蔽 token 和 cookie。
  - @amaster.ai/pi-browser-use（0.1.46，2026-12-03，Apache-2.0）：包装 Chrome DevTools MCP，支持网址的允许和阻止名单。
  - pi-browser-harness（0.19.2，2026-11-14，MIT）：经 CDP 控制用户正在用的 Chrome，40 个工具。
  - 另有两个 0.1.0 的小扩展。
- 有的扩展的同伴依赖还是旧包名 `@mariozechner/pi-coding-agent`；能不能用于 pi-durable 都没验证（推断）。

---

## 3. 在容器里运行 Chromium

### 3.1 Playwright、Puppeteer 对容器的建议

- Playwright 的 Docker 文档（[官方](https://playwright.dev/docs/docker)）：
  - 推荐 `--init`（回收僵尸进程）和 `--ipc=host`，原话"Without it, Chromium can run out of memory and crash"。
  - 镜像默认是 root，root 下 Chromium 的沙箱不可用。跑可信的代码可以用 root；访问不可信的网站时，建议换普通用户（`pwuser`），配合官方的 seccomp 配置。这份配置在 Docker 的默认配置上放开了创建用户命名空间要用的系统调用（[文件](https://github.com/microsoft/playwright/blob/main/utils/docker/seccomp_profile.json)）。
  - 原话"not recommended to use this Docker image to visit untrusted websites"，镜像的定位是测试和开发。
- Playwright 代码里的默认值：启动选项 `chromiumSandbox` 默认 false，不是 true 就加 `--no-sandbox`；默认参数里带 `--disable-dev-shm-usage`（[官方 API](https://playwright.dev/docs/api/class-browsertype)、[源码](https://github.com/microsoft/playwright/blob/main/packages/playwright-core/src/server/chromium/chromium.ts)）。
- Puppeteer（[官方](https://pptr.dev/troubleshooting)）：不加沙箱运行"strongly discouraged"；示例 Dockerfile 专门建了普通用户，注释写"so we don't need --no-sandbox"；要装中、日等文字的字体；Ubuntu 23.10 起 AppArmor 会阻止 Chrome for Testing 使用用户命名空间。

### 3.2 Chromium 的沙箱

- 第一层沙箱有两类：靠 setuid 辅助程序的，和靠非特权用户命名空间的，后者从 M43 起在内核支持时优先使用；第二层是 seccomp-bpf，过滤系统调用（[官方](https://chromium.googlesource.com/chromium/src/+/HEAD/sandbox/linux/README.md)）。
- 以 root 运行必须加 `--no-sandbox`，2017 年起按有效用户编号判断（[官方](https://codereview.chromium.org/2578483002)）。
- 关掉的风险：`--no-sandbox` "disables critical security features of Chromium"，"should never be used when browsing the open web"（[官方](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md)）。Chromium 开发者在论坛上说，只关 setuid 沙箱（`--disable-setuid-sandbox`）比全关好，至少保留 seccomp 那一层（[二手](https://groups.google.com/a/chromium.org/g/chromium-discuss/c/Gadd1O5fdA0)）。
- `NoNewPrivileges`：设了以后 setuid 位不再生效，而且子进程都继承（[内核文档](https://docs.kernel.org/userspace-api/no_new_privs.html)）。推断：setuid 沙箱在它下面用不了；用户命名空间沙箱不靠 setuid，不受影响；Chromium 装 seccomp 过滤前自己也会设这个标志，第二层不受影响。
- rootless Podman 里：推断容器里的 root 在 Chromium 看来有效用户编号是 0，不加 `--no-sandbox` 就不启动；换成容器里的普通用户，就要在容器里再建一层用户命名空间。没找到在 rootless Podman 里开着沙箱跑 Playwright 的直接记录，只找到一条普通用户运行时沙箱失败的报告（[二手](https://station.railway.com/questions/playwright-chromium-sandbox-fails-with-c-389a89df)）。

### 3.3 共享内存（/dev/shm）

- Podman 4.9.3 和 Docker 默认都是 64 MB；Podman 的文档说 `--ipc=host` "considered insecure"（[官方](https://docs.podman.io/en/v4.9.3/markdown/podman-run.1.html)）。
- 太小时 Chrome 会出错或崩溃；`--disable-dev-shm-usage` 把这些文件改放到临时目录（[官方提交](https://chromium.googlesource.com/chromium/src/+/1824e5752148268c926f1109ed7e5ef1d937609a%5E%21)）。Browserless 反对用这个参数、建议把 shm 设成 2 GB，理由是写临时目录更慢（[官方](https://docs.browserless.io/enterprise/docker/best-practices)）。
- cgroup v2 把 tmpfs 和共享内存算进创建它的 cgroup（[官方](https://docs.kernel.org/admin-guide/cgroup-v2.html)）。推断：浏览器用的共享内存算进容器的内存上限。

### 3.4 内存

没有和 TGA 条件相同的实测，下面只看量级：

| 来源 | 条件 | 结果 |
|---|---|---|
| 二手，2026-10-09（[链接](https://ecomexperts.au/blog/headless-browser-performance/)） | Chrome 154，10 个重型新闻、视频站，各一个标签页 | 稳定后新版 headless 约 2056 MB，headless-shell 约 1801 MB |
| 二手，2026-10-20（[链接](https://github.com/toolboxmd/chromeria/issues/572)） | 10 个真实网站，只跑一次 | headless-shell 2.8 GB，新版 headless 3.8 GB，有界面 4.1 GB |
| 二手，2026-12-05（[链接](https://github.com/omdsh-dev/dsh-ego-browser/issues/122)） | Windows | headless-shell 空跑 198 MB，打开 example.com 后 312 MB |
| 二手，摘要（[链接](https://pyba.readthedocs.io/en/latest/performance.html)） | 一次 Amazon 会话 | 峰值约 940 MB |
| Browserless 的档位表（官方） | 按档位给配置 | 5 到 10 个并发配 2 CPU、4 GB |
| Hermes（[官方](https://hermesagent.com/docs/user-guide/features/bot-screen)） | 远程桌面加有界面的浏览器 | Xvnc 加 Xfce 约 220 MB，有界面的 Chromium 约 0.5 到 1 GB；每个开着浏览器的屏幕规划 1.1 到 1.5 GB，启动前要求空闲内存至少 1536 MB |

- Gmail、淘宝这类站点没找到可靠的实测。
- Chromium 按可用内存设一个软的进程数上限，超过后复用同站点的进程；单进程模式"generally not a safe or robust process model"（[官方](https://chromium.googlesource.com/chromium/src/+/main/docs/process_model_and_site_isolation.md)）。OpenClaw 默认加 `--renderer-process-limit=2`（官方，见 3.8 节）。
- Lightpanda 这类轻量引擎自称内存约为 Chrome 的九分之一；一项二手对比里，换成它以后 GAIA 的成功率从 84.9% 降到 81.1%（[二手](https://dev.to/atani/16mb-vs-12gb-benchmarking-5-ai-browser-automation-tools-34pm)）。

### 3.5 有界面和无界面

- 新版 headless 从 Chrome 112 起和有界面的 Chrome 共用代码；旧版只作为单独的 `chrome-headless-shell` 提供。Playwright 默认用 headless-shell（[官方](https://developer.chrome.com/docs/chromium/headless)、[官方](https://playwright.dev/docs/browsers)）。
- 无界面也能远程看和接管：经 CDP 推画面、回传输入（Browserbase、Browserless 等，见 4.1 节）。
- 网站检测 headless 用到的信号：User-Agent 里带 `HeadlessChrome`、缺 `Accept-Language`、`navigator.webdriver` 为 true、Playwright 注入的全局变量等（[二手 castle.io 2025-03](https://castle.io/blog/how-to-detect-headless-chrome-bots-instrumented-with-playwright)）。

### 3.6 网站的机器人检测

- Google 可能拦截"being controlled through software automation rather than a human"的浏览器登录（[官方](https://support.google.com/accounts/answer/7675428)）。
- Manus：云浏览器用的是机房 IP，可能多出验证码，遇到时让用户接管；另提供用用户本机浏览器和 IP 的方式（[官方](https://manus.im/docs/features/cloud-browser)）。
- ChatGPT Work 的云浏览器：卡住时请用户接管，"each website ultimately decides"；请求用 Web Bot Auth（RFC 9421）签名，Cloudflare 把它列为已验证的 agent（[官方](https://help.openai.com/en/articles/20001280-using-cloud-browser-in-chatgpt)、[Cloudflare Radar](https://radar.cloudflare.com/bots/directory/chatgpt-agent)）。
- 国内：有第三方文章说平台的风控会看 IP 是不是机房的（[二手](https://developer.aliyun.com/article/1741485)）；淘宝等平台的官方说法没找到。

### 3.7 浏览器从哪来、怎么更新

| 来源 | 更新方式 | 说明 |
|---|---|---|
| Playwright 自带的 Chromium | 跟着 Playwright 升级，升级后重新安装浏览器；2026 年大约一个月一版，1.65.1（11-13）带 Chromium 159 | 开源的 Chromium，通常比 Chrome 正式版领先一版；没找到为安全修复单独发补丁的承诺（[官方](https://github.com/microsoft/playwright/releases)） |
| Chrome for Testing | 不自动更新，每个 Chrome 版本出一份；今天的稳定版是 160 | 定位是测试和自动化，只用于可信的内容；有 linux64、linux-arm64（[官方](https://developer.chrome.com/blog/chrome-for-testing)） |
| Google Chrome 的 .deb | 安装时配置 apt 源，推断靠 apt 更新 | Chrome 稳定版从 153 起两周一版，每周推安全更新（[官方](https://developer.chrome.com/blog/chrome-two-week-start)）；ARM64 版据报 2026 年二季度推出，未核实 |
| Debian 的 chromium 软件包 | 安全源跟进，trixie-security 今天是 156 | 有 arm64（[官方](https://tracker.debian.org/pkg/chromium)）；OpenClaw、browser-use 用 Debian 的基础镜像装它（3.8 节）；在 Ubuntu 里混用 Debian 的软件源，没找到官方说法 |
| Ubuntu 的 snap | — | `chromium-browser` 只是过渡包，实际装的是 snap；容器里 snapd 跑不起来（[官方](https://bugs.launchpad.net/bugs/1869963)） |

- 国内下载：Playwright 支持 `PLAYWRIGHT_DOWNLOAD_HOST` 和代理；npmmirror 有 Playwright 浏览器和 Chrome for Testing 的镜像（实测能打开）；有教程说镜像同步滞后时会 404（二手）。
- 中文字体：`playwright install-deps` 会装 `fonts-wqy-zenhei` 等；OpenClaw 装 `fonts-noto-cjk`；缺中文字体时显示成方块（官方、二手）。Playwright 可以按浏览器上下文设语言和时区（[官方](https://playwright.dev/docs/emulation)）。

### 3.8 现有项目怎么在容器里跑浏览器

- **OpenClaw**（[官方 Dockerfile](https://github.com/openclaw/openclaw/blob/main/scripts/docker/sandbox/Dockerfile.browser)、[官方](https://docs.openclaw.ai/gateway/sandboxing/images-and-setup)）：
  - 单独的浏览器容器，基于 Debian trixie，apt 装 chromium、中文字体、Xvfb、x11vnc、noVNC；普通用户 `sandbox`。
  - 始终加 `--no-sandbox --disable-setuid-sandbox`；只在开了 headless 时加 `--headless=new`；另有 `--disable-dev-shm-usage`、`--renderer-process-limit=2`；CDP 只绑 127.0.0.1。
  - 容器本身：有 init 进程，`no-new-privileges`，去掉全部特权，根文件系统只读。
  - noVNC 要密码、经短期链接打开。以前不设密码，2026-02 修复（[官方公告 GHSA-25gx-x37c-7pph](https://github.com/openclaw/openclaw/security/advisories/GHSA-25gx-x37c-7pph)）。
- **Hermes Agent**：本地用 Chrome for Testing，默认无头；`browser.headed: true` 开窗口，方便人处理登录和验证码（[官方](https://hermesagent.com/docs/user-guide/features/browser)）。
- **Anthropic computer-use-demo**：Ubuntu 22.04，Xvfb、x11vnc、noVNC，浏览器是 Firefox ESR；建议放进最小权限的虚拟机或容器，网络按域名白名单放行（[官方](https://github.com/anthropics/claude-quickstarts/tree/main/computer-use-demo)）。
- **browser-use**：基于 Python 的精简镜像，apt 装 chromium，普通用户，不带 Xvfb；在 Docker 里默认关沙箱（[官方](https://github.com/browser-use/browser-use/blob/main/Dockerfile)）。
- **Browserless**：建议 shm 设 2 GB；维护者说注入 `--no-sandbox` 是因为镜像没带 seccomp 配置（[官方](https://www.github.com/browserless/browserless/discussions/2478)）；许可是 SSPL 或商业许可。
- **Steel**：自托管镜像的两个端口都没有认证；Apache-2.0（[官方](https://github.com/steel-dev/steel-browser)）。

---

## 4. 查看和接管

### 4.1 远程看画面的几类技术

| 方案 | 浏览器要不要开界面 | 看得到什么 | 中文输入 | 例子 |
|---|---|---|---|---|
| Xvfb 加 VNC、noVNC（或 KasmVNC、TigerVNC） | 要 | 整个屏幕，包括浏览器外壳和系统对话框（推断） | noVNC 有长期的已知问题；KasmVNC 有输入法模式，有用户报告打不了中文 | Anthropic computer-use-demo、OpenClaw 的浏览器容器、Hermes Agent Screen |
| CDP 投屏（`Page.startScreencast`）加输入转发 | 不要 | 只有页面内容 | 文档都没写；`Input.insertText` 能把组好的文字直接送进页面（实验性接口） | Browserless、Browserbase、Steel、Hyperbrowser、Cloudflare、OpenClaw 的浏览器面板 |
| 本机 Chrome 的 `chrome://inspect`，经 SSH 端口转发 | 不要 | 页面内容，DevTools 里有实时画面 | 没查到 | Chrome 官方文档 |
| WebRTC（Neko、Selkies） | 要 | 整个屏幕 | Neko 有打不了中文、至今没关的 issue；Selkies 的文档写明支持拼音 | — |

- 远程桌面：
  - computer-use-demo 的镜像装 Xvfb、mutter、x11vnc、noVNC，建议分辨率 1024×768（[官方](https://github.com/anthropics/claude-quickstarts/blob/main/computer-use-demo/README.md)）。
  - Hermes 的 Xvnc 只监听权限 0600 的 Unix socket，原话"No TCP port, no VNC password"；画面经网关桥接给桌面版里的 noVNC，凭 30 秒有效的一次性票据进入（[官方](https://hermesagent.com/docs/user-guide/features/bot-screen)）。
  - noVNC 把按键发到画布上，而浏览器的输入法组合事件只对输入框生效（[二手](https://bugzilla.mozilla.org/show_bug.cgi?id=1077411)）。
- CDP 投屏：
  - 协议：画面是 jpeg 或 png，可设质量和尺寸，每收一帧要回一次确认；键鼠用 `Input.dispatchMouseEvent`、`dispatchKeyEvent`（[官方](https://raw.githubusercontent.com/ChromeDevTools/devtools-protocol/master/pdl/domains/Page.pdl)）。
  - "Screencasts only display page content"，投屏会拉低页面的帧率（[官方](https://developer.chrome.com/docs/devtools/remote-debugging)）；passkey 的对话框不在 OpenClaw 的实时预览里（[官方](https://docs.openclaw.ai/web/control-ui/panels.md)）。
  - Browserless 的实时链接：先加载一个页面再升级成 WebSocket，默认 JPEG 质量 70，可以设成只看不操作；链接里不含密钥，靠短期参数鉴权；人做完时脚本收到事件，文档提醒"Completion does not prove the human task succeeded"（[官方](https://docs.browserless.io/baas/interactive-browser-sessions/hybrid-automation)）。
  - OpenClaw 的浏览器面板：默认宽 1280、JPEG 质量 70，看得慢的人跳帧；每次打开用 60 秒有效的一次性令牌；人的输入支持按键、`insertText` 和按坐标点击，可以粘贴（[官方](https://docs.openclaw.ai/tools/browser-control)）。
- `chrome://inspect`：用 `ssh -L 9222:127.0.0.1:9222` 转发后，在本机 Chrome 里添加这个地址，打开的 DevTools "including a live view of the page"（[官方](https://developer.chrome.com/docs/automation-and-testing/debug-headless)）；安卓远程调试的文档写明投屏里的点击和键盘会转发过去（[官方](https://developer.chrome.com/docs/devtools/remote-debugging)），桌面上推断也一样。
- 调试端口等于完全控制浏览器：Chrome 136 起不允许对默认的数据目录开调试端口，理由是它被用来偷 cookie（[官方 2025-03-17](https://developer.chrome.com/blog/remote-debugging-port)）；Hermes 说回环地址上的 DevTools 端口，本机任何用户都能连（官方）；browser-use 新开的浏览器在 127.0.0.1 上开一个不需鉴权的调试端口（[官方](https://docs.browser-use.com/open-source/customize/browser/authentication.md)）。

### 4.2 产品的接管流程

- 共同的样子是三步：看（只读）、接管（键鼠交给人）、交还。
  - dots：Open computer、Take over、Return control（[官方](https://learn.chatgpt.com/docs/dots/computers-and-apps.md)）。
  - Perplexity：用户控制期间 agent 不能操作，同一时间只能一个人控制（[官方](https://www.perplexity.ai/help-center/en/articles/2026111201-using-the-cloud-desktop-in-computer.md)）。
  - Gemini：View live、Take over task、Go back to Gemini（[官方](https://support.google.com/gemini/answer/16596215)）。
  - ChatGPT Work：可以要一个接管链接，在手机或电脑上打开（[官方](https://help.openai.com/en/articles/20001280)）。
- Grok Bot：遇到单点登录、passkey、验证码、另一台设备上的确认、二维码时交给用户；用户只做卡住的那一步，点 I'm done，再告诉 Bot 继续（[官方](https://docs.grok.com/grok-bot/computer-and-apps)）。
- Hermes Agent Screen（[官方](https://hermesagent.com/docs/user-guide/features/bot-screen)）：
  - 用户接管期间，agent 调浏览器和电脑操作的工具都被拒绝，返回 `human_has_control`。
  - agent 不一直等：说明需要用户帮忙的步骤，然后结束这一轮；用户说"继续"才恢复；交还后先重新截图。
  - 文档说这只是工具层面的限制，不是系统层面的隔离。
- OpenClaw：浏览器面板有 Take control 和 Release control；agent 取回控制时拿到一张新截图（[官方](https://docs.openclaw.ai/tools/browser.md)、[官方](https://docs.openclaw.ai/gateway/cloud-workers/desktop)）。
- 多数产品没说 agent 怎么知道用户做了什么；已知的做法是交还后重新截图或读页面（推断）。

### 4.3 只有终端时

- OpenClaw 的网关只监听回环地址，用 `ssh -N -L` 转发端口后在本机浏览器里打开；文档提醒只转发网关的端口，不会带上其他预览（[官方](https://docs.openclaw.ai/gateway/remote)）。社区的 VPS 技能装 Xvfb、x11vnc、noVNC，`ssh -L 6080` 转发后打开 `localhost:6080/vnc.html`（[二手](https://clawhub.ai/skills/browser-vps-setup-skill)）。
- Hermes 的仪表板也经 SSH 转发打开（二手）；Agent Screen 要用桌面版看（官方）。
- 短期链接：OpenClaw 的投屏令牌 60 秒，Hermes 的票据 30 秒，Cloudflare 默认 5 分钟内要连上，Hyperbrowser 12 小时。多家提醒拿到链接就等于能操作，browser-use 的原话是"Anyone with that URL can drive the browser"（官方）。

---

## 5. 登录

### 5.1 密码不经过模型

- ChatGPT Work、dots：私密表单把密码"directly to the cloud browser, outside the model's view"，表单显示前有一个模型检查是不是钓鱼；两步验证码在同一个表单里填；可以接 1Password，已保存的登录再次使用时要用户确认（[官方](https://help.openai.com/en/articles/20001280)、[官方](https://learn.chatgpt.com/docs/enterprise/dots-security)）。
- Grok Bot：先用 Vault 里存的，再用密码管理器，最后弹安全表单；邮件验证码可以从连接的邮箱里读；1Password 每次填写要批准，批准 30 天后失效（[官方](https://docs.grok.com/grok-bot/vault)、[官方](https://support.1password.com/1password-grok-bot/)）。
- Gemini：不要把登录信息输进对话，接管后在网页上填（官方）。
- Perplexity：已保存的登录只在 https、主机名匹配时才填（官方）。
- Manus：原话"doesn't store your passwords"；用户同意后，手动登录后的 cookie 和 localStorage 加密保存、跨设备同步（[官方](https://manus.im/docs/features/cloud-browser.md)，后一条摘要）。
- OpenClaw：建议手动登录，自动登录可能触发反机器人机制甚至被锁号；原话"Keep credentials out of chat"（[官方](https://docs.openclaw.ai/tools/browser-login)）。
- 两步验证、短信、扫码：多数交给用户接管；只有 Grok Bot 明确写了二维码交给用户；国内网站的扫码登录没查到官方资料。

### 5.2 登录状态存在哪、怎么清掉

- Playwright：`launchPersistentContext` 存在用户数据目录里，同一个目录不能同时开多个浏览器；`storageState` 存 cookie 和 localStorage，文档提醒这个文件"may contain sensitive cookies"（[官方](https://playwright.dev/docs/auth)）。
- Browserbase 的 Contexts：保存整个用户配置目录，静态加密；建议一个网站的一个账号用一个；同一个并发使用可能被网站强制登出（[官方](https://docs.browserbase.com/platform/browser/core-features/contexts.md)）。
- 几套：Hermes 每个 agent 一套；Grok Bot 账户下所有 Bot 共用一个浏览器，一个登录了其他都能用（官方）。
- 加密：Linux 上没有密码钥匙串时，Chromium 退到明文存储（`--password-store=basic`）（[官方](https://chromium.googlesource.com/chromium/src/+/main/docs/linux/password_storage.md)）；cookie 用写死的密钥加密，等于只是混淆（[二手，源码转述](https://docs.rs/chromium-crypto/0.4.2/src/chromium_crypto/linux.rs.html)）。
- 清掉的粒度：ChatGPT 可以清全部网站或单个网站，"Clearing a site's data signs you out"；Manus 可以按账号登出或全部清掉；Gemini 长时间不活跃时自动删除；Perplexity、Grok 从保存的登录里删一条，网站并不登出（官方）。
- 同一台电脑上的代码读得到：dots 原话"Code on the dot's computer can read an app token or browser cookie"；Hermes 原话"Screens are work surfaces, not security boundaries"；browser-use 原话"Code the model writes can read their cookies"（官方）。
- 会话多久过期：dots 一直有效，直到用户登出或网站让它过期（官方）；有的网站把会话和登录时的地点绑在一起，Browserbase 建议用固定地点的代理（[官方博客](https://browserbase.com/blog/keep-browser-sessions-logged-in)）。

---

## 6. 对外操作：走接口还是走浏览器

### 6.1 主流做法

- 有接口时优先走接口：ChatGPT 的云浏览器原话"Prefer a connected app or plugin when it supports the task directly"（[官方](https://help.openai.com/en/articles/20001280-using-cloud-browser-in-chatgpt)）；Grok Bot 说应用接口"more reliable than clicking through a website"，没有接口的服务才用浏览器（[官方](https://docs.grok.com/grok-bot/computer-and-apps)）。
- 邮件：
  - Claude 的 Gmail 连接器能发送、回复、转发，Auto 模式以外每次先问（[官方](https://support.claude.com/en/articles/10166901-use-google-workspace-connectors)）；发送功能是 2026-08 加的（二手）。
  - xAI Grok 的 Gmail 连接器：基础权限只读，只有开启发送工具时才申请 `gmail.send`（[官方](https://docs.grok.com/grok/connectors/gmail-google-calendar)）。
  - Grok Bot 有自己的邮箱；定时任务发的邮件先存草稿，等用户按发送，原话"there's no option for unattended sending"；邮件里的指令不算用户授权（[官方](https://docs.grok.com/grok-bot/computer-and-apps)）。
  - Manus：原话"Manus reads on its own. Emails and calendar changes wait for you."，发送前给出能改收件人和正文的草稿（[官方](https://manus.im/connectors/gmail)）。
  - OpenClaw：gog 技能（Google Workspace 的命令行工具，OAuth）发信，技能里写"Confirm before sending mail"；himalaya 技能走 IMAP/SMTP（[官方](https://app.unpkg.com/openclaw@2026.9.2/files/skills/gog/SKILL.md)、[官方](https://app.unpkg.com/openclaw@2026.9.2/files/skills/himalaya/SKILL.md)）。
  - Hermes：邮件网关走 IMAP/SMTP，密码放在 `.env`，Gmail 用应用专用密码（[官方](https://hermesagent.com/docs/user-guide/messaging/email)）；himalaya 技能提醒发送失败后重试可能重复发信（[官方](https://raw.githubusercontent.com/NousResearch/hermes-agent/main/skills/email/himalaya/SKILL.md)）。

### 6.2 邮件的接口

- Gmail API（[官方](https://developers.google.com/workspace/gmail/api/auth/scopes)、[官方](https://developers.google.com/identity/protocols/oauth2)）：
  - `gmail.send` 属于敏感权限；`gmail.compose`、`gmail.readonly`、`gmail.modify` 属于受限权限，正式发布要每年做一次安全评估。
  - 个人自用（"only a few users, all of whom are known personally to you"）可以免审核；应用停在"测试"状态时，刷新令牌 7 天过期；6 个月不用也失效；改密码后，带 Gmail 权限的令牌失效。
  - Google 官方的 Gmail 远程 MCP 服务：发送默认要用户确认，经 MCP 的表单弹出带收件人的确认框；起草不用确认；客户端不支持这种确认时调用报错；无人值守的 agent，待确认的请求 7 天后过期（[官方](https://developers.google.com/workspace/guides/mcp-elicitation)）。
- Gmail 的应用专用密码：要先开两步验证（[官方，摘要](https://support.google.com/accounts/answer/185833)）。
- Outlook.com：2024-09-16 起不能再用基本认证，IMAP、SMTP 都要 OAuth（[官方](https://support.microsoft.com/office/c5d65390-9676-4763-b41f-d7986499a90d)）。
- QQ 邮箱、163 邮箱：IMAP/SMTP 默认关闭，在设置里开启、短信验证后拿到授权码，只显示一次；QQ 改密码后授权码失效（二手；两家的官方帮助页没抓到）。
- himalaya：Rust 写的命令行邮件客户端，支持 IMAP/SMTP、Gmail API、Microsoft Graph 等；最新 v3.0.0（11-26，推断是 2026 年），加了 MCP 服务器；OAuth 改由外部的令牌工具提供（[官方](https://github.com/pimalaya/himalaya)）。
- 中国内地：Gmail 2014 年起被封，IMAP、POP 也不通（[二手](https://time.com/3648264/google-gmail-china-censorship/)）；googleapis.com 能不能访问，没查到。

### 6.3 凭据放在哪

- 后端持有，经工具调用：Claude Managed Agents 的 MCP 凭据按服务地址绑定，连接时注入，不进沙箱（[官方](https://platform.claude.com/docs/en/managed-agents/vaults)）。
- 放进执行环境：Hermes 的 `.env`、himalaya 的配置文件、gog 在本地存的 OAuth（官方）。
- 出口代理把占位符换成真值：Managed Agents 默认只替换请求头，自建的沙箱暂不支持（官方，同上）；Deno Sandbox、Fly tokenizer 等也有类似做法（官方）。IMAP/SMTP 不是 HTTP，这种替换能不能用，没查到。

### 6.4 花钱

- Claude in Chrome 禁止购买（[官方](https://support.claude.com/en/articles/12902446-claude-in-chrome-permissions-guide)）；ChatGPT agent 购买前先征得许可，拒绝银行转账（[官方 2025-07](https://openai.com/index/introducing-chatgpt-agent/)）。
- 带约束的付款授权：
  - ChatGPT Wallet：只给有 dot 的美国 Plus、Pro 用户；用户核对商家、商品、总价后用生物识别批准，每次一个支付令牌代替卡号（[官方](https://help.openai.com/en/articles/20001654-making-purchases-with-chatgpt-wallet)）。
  - Stripe 的 Shared Payment Token：绑定一个卖家，有金额上限和过期时间，可以撤销（[官方](https://docs.stripe.com/agentic-commerce/concepts/shared-payment-tokens.md)）；Link 的 agent 钱包只面向美国和加拿大，Meta Muse 用它（[官方](https://docs.stripe.com/agentic-commerce/link-cli)、[官方](https://stripe.com/newsroom/news/stripe-helps-meta-muse-shop-with-link)）。
  - Google AP2：用户不在场时用"open mandate"写约束：允许的商户、金额范围、累计预算、执行日期；碰到满足不了的约束，退回用户在场的流程（[官方](https://ap2-protocol.org/ap2/specification/)）。
  - Visa、Mastercard 的 agent 付款方案多面向企业或还在试点（官方，部分摘要）。
- 国内：
  - 支付宝 2026-05 推出 AI 钱包，可以设预算和消费场景，付款要刷脸、指纹或密码，称已支持 Claude Code、Hermes 等框架（[二手](https://news.qq.com/rain/a/20260526A0AEL400)）。
  - 微信支付 2026-06 推出 AI 专属卡，由 AI 发起、用户在手机上确认，以后向"符合接入规范的智能体平台"开放（[二手](https://finance.sina.com.cn/tech/roll/2026-06-17/doc-inictaev6080098.shtml)）。
  - 自建 agent 怎么接入，两家都没查到官方文档。

### 6.5 发帖、私信

- X：按次付费，发帖 0.015 美元，带链接的 0.2 美元（[官方](https://docs.x.com/x-api/getting-started/pricing)）。
- Reddit：2025-11 起访问接口要先审批（二手）。
- Bluesky：免费，用应用专用密码登录就能发（官方，摘要）。
- 微信公众号：2025-07 起，个人主体失去发布接口（[官方](https://developers.weixin.qq.com/doc/subscription/en/guide/product/publish.html)）。
- 微博：有官方的命令行工具，要实名并开通套餐（二手，摘要）。
- 小红书、知乎：没有公开的发帖接口，社区工具靠浏览器自动化，cookie 会过期，连续发帖会触发验证码（二手）。

---

## 7. 对外操作的确认

### 7.1 各产品的审批模式

- **Claude in Chrome**（[官方](https://support.claude.com/en/articles/12902446-claude-in-chrome-permissions-guide)）：
  - 三种模式：每个动作都问；每个动作先由安全分类器审，不安全的拦下，反复被拦就退回逐个问；不检查。
  - 计划批准：先列出要去的网站和做法；批了以后"Claude will not deviate from the stated plan without requesting your permission first"，计划外的网站另外批。
  - 任何模式下都要明确许可的：授予授权、向网站输入敏感信息、永久删除等。直接禁止的：购买和金融交易、建账户、处理信用卡和证件、照邮件或网页里的指令做事。
- **Claude Code**（[官方](https://code.claude.com/docs/en/permission-modes)）：批 plan 的效果是切换权限模式，不是批了计划里的具体命令。auto 模式由分类器审查；用户在对话里说"别 push"会成为拦截的依据，"Claude's own judgment that a condition was met does not lift it"；连续拦 3 次或累计拦 20 次，退回人工询问。
- **Codex**（[官方](https://learn.chatgpt.com/docs/agent-approvals-security)）：越出沙箱才问；auto-review 把审批交给独立的审查 agent，它看压缩后的对话和确切的请求；各环节失败一律按拒绝处理；MCP 工具声明了 destructive 时总要审批。
- **OpenAI**：ChatGPT agent 的确认靠训练，系统卡给的召回率是 91%；登录邮箱、银行这类场景开 watch mode，用户离开页面就暂停（[官方 2025-07](https://deploymentsafety.openai.com/chatgpt-agent/user-confirmations)）。云浏览器对难以撤回的动作"will ask you for confirmation in chat"，网站访问另有三档许可（[官方](https://help.openai.com/en/articles/20001280-using-cloud-browser-in-chatgpt)）。
- **dots**：影响账户或分享信息的动作先自动审查，结果分三种：直接执行、要批准、交给用户自己做；自定义规则用自然语言写，分"直接做、你说了才做、先问、交给你"四档；"drafting is not sending"（[官方](https://learn.chatgpt.com/docs/dots/controls.md)）。
- **Gemini Agent**：发消息、删数据、购买、提交网页表单前都先问；用户拒绝后"Gemini stops and doesn't try another way"（[官方](https://support.google.com/gemini/answer/16596215)）。
- **Chrome 的 agent 功能**：进入银行、医疗等敏感站点前确认，依据是"deterministic check against a list of sensitive sites"；另有一个只看动作元数据的审查模型，可以否决动作（[官方 2025-12](https://blog.google/security/architecting-security-for-agentic/)）。
- **Meta Muse**：Sentinel 在 agent 之外独立运行，是"sole permission authority"，按用户给每个连接器设的策略放行、拒绝或询问；浏览器能认出结账页，每次购买都要批准，另有分类器拦"高风险的表单提交"（[官方 2026-09](https://muse.ai/blog/security-and-safety-for-ai-agents-our-approach-with-muse)）。批准的选项有一次、这个任务、这个网站、总是、拒绝（摘要）；购买和发送不能设成总是允许（二手）。
- **Grok Bot**：Auto Review 由模型逐个审查动作，只把用户本人的消息当请求，原话"Text from somewhere else… doesn't count as your request"；规则用自然语言写，"先问"和"自动放行"各最多 20 条（[官方](https://docs.grok.com/grok-bot/approvals-security-and-privacy.md)）。
- **Hermes**：默认 smart 模式，辅助模型评估风险：低风险放行、危险的拒绝、拿不准的问人（[官方](https://hermesagent.com/docs/user-guide/security)）。
- **Manus**：到支付页暂停，让用户接管；下单、发邮件前要批准（摘要）。

### 7.2 批的是什么

- 工具加参数的模式：
  - Claude Code 的 `Bash(git push *)`、`WebFetch(domain:*.x.com)`，按拒绝、询问、允许的顺序求值（[官方](https://code.claude.com/docs/en/permissions)）。
  - Codex 的前缀规则，多条命中时取最严的（[官方](https://learn.chatgpt.com/docs/agent-configuration/rules.md)）。
  - OpenClaw 的"总是允许"绑定确切的参数和工作目录，可以设有效天数（[官方](https://docs.openclaw.ai/tools/exec-approvals.md)）。
- 范围和时长：Muse 有一次、会话、任务、限时、永久，原话"bound to the particular connector/destination and use case"（官方）；Hermes 有一次、会话、永久（官方）。
- 付款的约束：见 6.4 节（AP2 的商户、金额范围、预算、期限；Stripe 令牌的卖家、金额上限、过期时间）。

### 7.3 怎么核对

- 后端按规则匹配：
  - Claude Code：原话"Permission rules are enforced by Claude Code, not by the model"；复合命令拆开逐个匹配；文档承认"patterns that try to constrain command arguments are fragile"（[官方](https://code.claude.com/docs/en/permissions)）。
  - OpenClaw：批准绑定工作目录、参数、环境变量和可执行文件，批准后再改参数无效，用过的"允许一次"不能再用；审批框上的收件人、金额摘要"display-only and never affect authorization"（[官方](https://docs.openclaw.ai/tools/exec-approvals.md)）。
  - Muse：原话"Approvals… are strict capabilities, not conversational suggestions"；批准框在客户端界面上，不在对话里，答复直接交给 Sentinel；之后的调用要和批准的范围完全匹配（官方）。
- 浏览器里怎么认出"点发送、点支付"，各家组合三样：
  - 模型自己判断：ChatGPT agent、Gemini；
  - 站点或页面的规则：Chrome 的敏感站点清单、Muse 认出结账页、MCP 工具的 destructive 声明；
  - 单独的审查模型或分类器：Claude in Chrome、Chrome、Muse、Codex、Grok Bot、dots。

  没有一家公开判定方法（推断）。

### 7.4 中途碰到没批过的，或者没人看着时

- 停下来等批准：
  - Anthropic《Building always-on agents》：每个工具调用有三种结局：执行、拦下、等批准；等批准时"the run ends and the session is saved mid-call"，用户的答复作为收件箱事件进来，开一个新的 run 恢复；等待期间可以先处理别的事（[官方 2026-11-13](https://claude.com/blog/building-always-on-agents)）。
  - Claude Code 的 defer：只在非交互模式、一轮只有一个调用时生效；恢复时钩子再跑一次；没有超时（[官方](https://code.claude.com/docs/en/hooks.md)）。
- 超时算拒绝：Hermes 默认 300 秒，定时任务和 webhook 默认直接拒绝（官方）；OpenClaw 待批的请求 30 分钟过期，并告诉原对话命令没执行（官方）；Grok Bot 聊天里的请求不过期，后台任务的 30 分钟过期（官方）。
- 存草稿：Grok Bot 定时任务的邮件存草稿，等用户按发送（官方）。
- 跳过、接着做：Claude Code 非交互的 auto 模式下，被拦的动作不执行，运行继续（官方）；Codex 把超时和拒绝分开报给 agent，原话"timeout alone does not mean the action is unsafe"（官方）。

### 7.5 界面

- 终端：Claude Code 的选项是允许、允许并不再问（可按 Tab 改规则）、切到 auto 模式、拒绝（官方）；近期修过两类问题：环境变量前缀藏起命令的一部分，名字里藏控制字符或文字方向字符（[官方 CHANGELOG](https://raw.githubusercontent.com/anthropics/claude-code/v2.1.325/CHANGELOG.md)）。
- OpenClaw（[官方](https://docs.openclaw.ai/tools/exec-approvals.md)）：
  - 桌面面板显示完整命令，复制时把控制字符和不可见字符转成看得见的转义，截断只影响显示，单按回车不算批准。
  - 聊天渠道里用 `/approve <编号> allow-once|allow-always|deny`，按钮本质上就是发这条命令；只有指定的人能批。
- Hermes：回复 yes、no 或 `/approve`、`/deny`，可以限定谁能批（官方）。
- Grok Bot：卡片显示操作和输入，带"This can't be undone"这类警告（官方）。
- 显示的和实际执行的不一样：有研究用大段注入文字把真实的命令挤出可见区域（[二手 Checkmarx 2025-09](https://checkmarx.com/zero-post/bypassing-ai-agent-defenses-with-lies-in-the-loop.md)）。一篇 2026 年的论文建议：按真实的动作渲染审批内容，agent 写的描述只当不可信的文本；批准绑定到动作的哈希；审批走 agent 碰不到的通道（[论文](https://arxiv.org/html/2606.02668)）。

### 7.6 agent 框架里"停下来等批准、之后接着跑"

| 框架 | 状态存在哪 | 怎么恢复 |
|---|---|---|
| LangGraph 的 interrupt | checkpointer 按会话保存，生产环境用 Postgres 等 | `Command({resume})`；恢复时整个节点重跑，interrupt 之前的副作用要能重复执行（[官方](https://docs.langchain.com/oss/javascript/langgraph/interrupts)） |
| OpenAI Agents SDK | 运行状态可以序列化成字符串，跨进程恢复 | 处理 `interruptions` 里的待批项后接着跑；恢复时不校验快照的真伪（[官方](https://openai.github.io/openai-agents-js/guides/human-in-the-loop/)） |
| Vercel AI SDK | 消息历史里 | 返回审批请求，把审批结果加进消息再调用一次（官方） |
| Claude Agent SDK 的 `canUseTool` | 进程内等待，可以一直挂着 | 要长时间等就改用 defer，让进程退出，之后从存下的会话恢复（[官方](https://code.claude.com/docs/en/agent-sdk/user-input.md)） |
| MCP 的 elicitation | 嵌在一次工具调用里 | 回复接受、拒绝或取消；表单模式不得索要密码或支付凭证（[官方 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation)） |
| Temporal | 持久的工作流 | 用 signal 送达决定，带超时；等待期间不占算力（[官方](https://docs.temporal.io/ai-cookbook/human-in-the-loop-python.md)） |

### 7.7 提示注入和确认

- Meta 的 Agents Rule of Two：处理不可信输入、碰得到私密数据、能对外通信，三样同时具备时要人监督；同时提醒用户会"blindly confirming"（[官方 2025-10-31](https://ai.meta.com/blog/practical-ai-agent-security/)）。
- CaMeL：给值加上能力标签，比如发邮件的收件人必须可信，不认识就让用户批准；作者承认用户会疲劳，"say 'yes' to everything"（[论文](https://arxiv.org/abs/2503.18813)）。
- 相关做法：Muse 读过用户数据的进程失去自动放行；Claude in Chrome 禁止照网页或邮件里的指令做事；Grok Bot 只把用户本人的消息当请求（官方）。

---

## 8. pi-durable 1.5.0 的相关机制（本地核实）

路径缩写：D 指装好的包 `node_modules/@earendil-works/pi-durable/dist`，S 指本地 pi 克隆的 `pi/packages/durable`。

- **`beforeTool`**：
  - 签名是 `beforeTool(call, api, context)`，可以是异步的；拿得到调用的名字和参数、对话编号、读条目和文档的接口、中止信号；拿不到执行环境（D/harness/types.d.ts:874-959）。
  - 只能返回"拦下"（`block`）或改写参数。拦下时写一条出错结果"Tool call blocked: <理由>"，模型看到以后 run 接着跑；钩子抛错也按拦下处理（D/harness/tool.js:70-92）。
  - 没有超时。钩子等着的时候，这次调用、这一轮、这个对话都算忙；按顺序执行的一轮，后面的调用要等它（S/docs/spec.md:5122-5124）。钩子不理会中止信号的话，中止和关闭会一直等它（S/docs/spec.md:6502-6504）。
  - 后端重启（正常关闭或崩溃）以后，这一步从头再跑，`beforeTool` 再调用一次；`memo` 跨次保留，测试里就有一个叫 `approval:decision` 的 memo（S/test/harness-tools.test.ts:898-916）。连续崩溃 5 次还没有进展，就以出错结束。
- **没有从外部唤醒的机制**：
  - 任务的状态有"等别的任务"（`waiting`）和"睡到某个时间"（`sleeping`），原话"A sleep cannot be woken early except by an abort"（S/docs/spec.md:2798-2799）。
  - 宿主能做的只有新建任务和中止；没有改任务状态、替工具写结果的公开接口（D/types.d.ts:893-953、S/docs/spec.md:5081-5085）。
  - `onWake` 只告诉宿主什么时候要有进程在跑，不能提前唤醒任务（D/harness/types.d.ts:654-662）。
- **在工具里一直等**：工具的执行函数可以 await 很久，没有超时；这期间对话一直忙，用户发的 steer 要等这一轮的工具全部结束才进上下文（S/docs/spec.md:3002-3005）。推断：如果"批准"作为 steer 发进来，会和正在等批准的工具互相等。后端重启时，没声明可以重跑的工具得到"被中断"的结果（D/harness/tool.js:113-141）。
- **收件箱和自定义条目**：提交分三种：用户输入（可以带自定义类型的条目，模型照样看作用户消息）、直接写入一条条目、不带消息接着跑。只有类型和数据、没有 `model` 字段的条目只用来显示，模型看不到，对话忙时也立即追加（S/README.md:557-591、D/submissions.js:183-189）。钩子能读条目和文档。
- **自定义任务**：扩展可以注册自己的持久任务，有阶段、检查点、memo、睡眠、等别的任务；工具里可以建一个任务再等它结束。库里没有现成的"等批准"任务（D/types.d.ts:225-339）。
- **现成的示例**：
  - README 和规范里只有"拦下"的写法：`isDangerous(call) ? { block: "Needs approval" }`（S/README.md:235）；以及计划模式：`beforeTool` 读对话的文档，开启时拦下写操作（S/docs/spec.md:3483-3497）。
  - 示例 26 的计划模式：`submit_plan` 工具返回 `control: { terminate: true }`，让这次回答结束；宿主切换模式后发一条新消息"Go ahead."接着做（S/test/examples/26-plan-mode.ts:40-102）。这是唯一现成的"结束回答、等人回来"的样子。
  - 规范原话：提交的回调里"Never await … humans"（S/docs/spec.md:6431-6433）。
- **做拦截的扩展可能被漏掉**：对话用数组选择扩展时，漏了做拦截的扩展就不受它约束；没有对整个注册表生效的钩子（S/docs/spec.md:6482-6484）。
- **pi-mcp 1.5.0**：不内置 MCP 的 elicitation，服务器发来的请求只处理 `ping` 和 `roots/list`；但可以声明这项能力、注册自己的处理函数，状态只在内存里的连接上（`node_modules/@earendil-works/pi-mcp` 的 README.md:115-131、dist/client.js:323-354）。

---

## 9. 与 TGA 相关的待讨论问题

背景（TGA 现状）：

- 执行环境是同一台服务器上一个长期的 rootless Podman 容器，所有对话共用；agent 在里面是 root；容器的内存上限 2 GiB，服务器一共约 3.4 GiB、没有交换分区；容器里能新建用户命名空间；经后端执行的进程带 `NoNewPrivileges`（SPEC 3.10、9.1、第 8 节）。
- 服务器在中国内地，访问境外网站靠开发者在系统层面配的网络（SPEC 第 8 节）。
- 客户端只有 CLI，经 SSH 隧道连后端（SPEC 9.1）。
- 模型主要用国内厂商的；deepseek-flash 不支持对话中途的系统消息（SPEC 3.11）。
- 确认的范围已定：只确认以开发者的名义对外、收不回来的操作；要问就在任务开头问；没人看着的提醒、后台任务在建的时候批好；批准由后端记下、调用时核对（DECISIONS 2026-12-10，STATUS 待办）。
- 原始日志只追加，是唯一的事实来源（AGENTS.md 架构约束）。

问题，按依赖排序：

1. **怎么操作浏览器**：
   - 按结构、看截图，还是混合？相关事实：按结构只要文字模型；看截图要 GUI-Plus、Qwen3-VL 这类模型，坐标约定各家不同；NeurIPS 2026 的实验里编号换成坐标，成功率降 0.15 到 0.28；canvas、跨域 iframe 只能靠截图（2.1、2.3 节）。
   - 工具做成什么样：TGA 自己写工具（经 CDP 或 Playwright 驱动），让 agent 在容器里经 bash 调命令行（Playwright CLI、agent-browser），接一个 MCP 服务（Playwright MCP、Chrome DevTools MCP），还是用 pi 社区的扩展？相关事实：MCP 和命令行的 token 只差约 6%；pi 社区的扩展是给 pi-coding-agent 写的，没验证能否用于 pi-durable（2.1、2.5、2.6 节）。经 bash 调命令行时，后端怎么知道某一步是不是要确认的对外操作？
   - 截图和页面快照要不要进原始日志、占多大？相关事实：Anthropic 每张截图约 1,000 到 1,800 token；Playwright MCP、Playwright CLI 把快照写到文件、只返回路径（2.1、2.5 节）。
2. **浏览器放在哪**：
   - 放进现有的容器，单独一个容器，还是另一台机器？相关事实：容器里 agent 是 root，Chromium 在 root 下必须关沙箱；同一台电脑上的代码读得到 cookie，同一个容器里的 bash 能读浏览器的配置文件夹；OpenClaw 用单独的容器和普通用户，仍关着沙箱（3.2、3.8、5.2 节）。
   - 要不要开着 Chromium 的沙箱？要开就得在容器里用普通用户加用户命名空间沙箱，这台 Podman 上还没实测（3.2 节）。
   - 内存够不够：2 GiB 的上限里留多少给浏览器，限不限标签页数；共享内存也算进上限（3.3、3.4 节）。
   - 有界面还是无界面，取决于下一条的查看方式（3.5、4.1 节）。
3. **开发者怎么看到、接管**：
   - 远程桌面还是 CDP 投屏？相关事实：远程桌面要浏览器开着界面，Hermes 的规划值是每屏 1.1 到 1.5 GB；CDP 投屏只看得到网页本身，passkey 这类浏览器自己的对话框看不到（4.1 节）。
   - 中文输入：noVNC、Neko 有已知问题，Selkies 称支持拼音，CDP 的 `insertText` 能送组好的文字，粘贴是共同的兜底（4.1 节）。
   - 只有 CLI 时，经 SSH 隧道转发一个端口、在本机浏览器里打开，还是另给短期链接？调试端口等于完全控制浏览器（4.1、4.3 节）。
   - 接管时 agent 怎么停、交还后怎么接着做？相关事实：Hermes 让浏览器工具返回"人在控制"、结束这次回答，交还后重新截图（4.2 节）。
4. **登录**：
   - 登录状态存在哪：一套配置给所有对话共用（Grok Bot），还是分几套（Hermes 每个 agent 一套）？清掉时按网站还是全部清（5.2 节）？
   - 只靠接管后手动登录，还是接密码管理器（5.1 节）？
   - 机房 IP 的风控、国内网站的扫码登录怎么办？要不要留一条"用开发者自己电脑上的浏览器"的路（dots、Manus 有）（3.6、5.1 节）？
   - 登录状态算不算要备份的数据：现在工作文件夹每周备份，容器的可写层不备份（SPEC 9.2）。
5. **对外操作走浏览器还是走接口**：
   - 邮件用哪个邮箱？Gmail 在国内要靠代理，测试状态的令牌 7 天过期；QQ、163 用授权码走 IMAP/SMTP；凭据放在后端还是容器里（6.2、6.3 节）？
   - 付款：给自建 agent 的付款方案基本只面向美国，支付宝、微信没有公开的接入文档；要不要一律交给开发者自己付（6.4 节）？
   - 发帖：小红书、知乎只能靠浏览器（6.5 节）。
6. **确认怎么做**：
   - 开头批的是"计划"（网站加做法），还是"有范围的能力"（收件人、网站、金额上限、期限）（7.1、7.2 节）？
   - 后端怎么核对：按结构化的参数精确匹配，还是加一个审查模型？浏览器里的一步怎么认出是对外的：模型自己声明、按站点和页面的规则，还是分类器（7.3 节）？
   - 批准记在哪：自定义文档、原始日志里的条目，还是别处？怎么和"原始日志是唯一的事实来源"对上（第 8 节）？
   - 中途或后台碰到没批过的：拦下、让模型在回答里说明；结束这次回答、等开发者回来（计划模式示例的样子）；存草稿；超时算拒绝？pi-durable 没有挂起再唤醒的机制，在钩子或工具里一直等会占着对话（第 8 节）。
   - CLI 上怎么显示、怎么批：显示的和实际执行的怎么保证一致（控制序列、双向文字控制符、截断、注入的填充文字）；批准作为对话里的一条消息，还是走模型碰不到的通道（7.5 节，Muse 的做法）？
   - 确认要覆盖所有对话：pi-durable 按数组选扩展时，可能漏掉做拦截的扩展（第 8 节）。
7. **浏览器怎么保持更新**：Playwright 自带的、Chrome for Testing、Chrome 的 .deb、Debian 的 chromium，各自的更新方式和节奏；更新要不要重建容器；国内下载走镜像还是代理（3.7 节）。

---

## 10. 出处

- 各节正文里的链接就是出处，标了"官方""二手""推断""摘要"，有日期的写了日期。
- 本地资料：
  - pi-durable 1.5.0：装好的包 `node_modules/@earendil-works/pi-durable/dist`（`harness/types.d.ts`、`harness/tool.js`、`types.d.ts`、`submissions.js`）；本地 pi 克隆的 `pi/packages/durable`（`README.md`、`docs/spec.md`、`test/harness-tools.test.ts`、`test/examples/26-plan-mode.ts`）。
  - pi-mcp 1.5.0：`node_modules/@earendil-works/pi-mcp` 的 `README.md`、`dist/client.js`。
- 相关的旧调研：[agent-cloud-computer.md](./agent-cloud-computer.md)（云电脑、凭据、查看和接管的大方向）、[web-search-fetch.md](./web-search-fetch.md)（网页抓取）。
