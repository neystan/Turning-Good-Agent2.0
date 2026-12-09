# agent 的云电脑调研：执行环境的形态、隔离、保留和凭据

调研目的：开始 B-2（执行环境隔离）之前，开发者要求了解成熟的个人 agent 和通用 agent 产品怎么给 agent 分配"云电脑"：电脑是什么、给谁用、活多久、坏了怎么重建、agent 循环放在哪里、密钥放不放进去、网络怎么管。本文只记录事实，不包含 TGA 的设计决定；涉及 TGA 的内容集中在第 8 节，只列问题。

范围：

- 个人 agent：OpenAI dots、Meta Muse、xAI Grok Bot、Manus、Genspark、Perplexity，以及国内的扣子、Kimi、智谱 AutoGLM、MiniMax、百度红手指 Operator。
- 大厂的任务型和企业型产品：OpenAI ChatGPT Work、Codex cloud、Agents API；Anthropic Claude Managed Agents、Claude Code 网页版、Claude Cowork、computer use 参考实现、Claude Code 本地沙箱；Google Jules、Gemini Tasks、Agent Platform Sandbox、Agent Compute Engine；Microsoft Windows 365 for Agents、Copilot Studio、Researcher。
- 开源、可自托管：OpenClaw、Hermes Agent、Agent Zero、OpenHands、Letta。
- 沙箱基础设施：E2B、Daytona、Modal、Fly.io Sprites、Cloudflare Sandbox、Vercel Sandbox、AWS Bedrock AgentCore；国内的阿里云无影 AgentBay 和 Agent Sandbox、腾讯云 Agent Runtime、火山引擎 AgentKit。
- 隔离技术的背景：bubblewrap、容器、gVisor、Firecracker，以及 Ubuntu 24.04 上的限制。
- 本地核实：pi-durable 1.5.0 的执行环境接口、pi-env 1.5.0 的包内容、Ubuntu 24.04 的 AppArmor 配置。

方法：8 个子智能体分头读官方文档、官方博客和帮助中心；官方没说的才用二手资料（媒体报道、署名分析、实测文章），标"二手"；根据间接证据得出的标"推断"。官方文档大多不标日期，没写日期的都是 2026-12-09 读到的版本。几处官方页面抓不到正文，只用了搜索摘要或转载页，在原处注明。调研时间 2026-12-09。

> 状态：初稿，待开发者审阅。

---

## 1. 速览

### 1.1 各家的云电脑

| 产品 | 电脑是什么 | 给谁、活多久 | agent 循环 | 密钥 |
|---|---|---|---|---|
| OpenAI dots | 云电脑加浏览器，和 ChatGPT Work 同一套设施；类型未披露 | 每个 dot 一台，删 dot 才删；快照跨会话保存 | 云端协调（推断在电脑外） | 密码经私密表单填进浏览器，模型看不到 |
| Meta Muse | 每个用户一台 Linux 虚拟机，agent 跑在里面的 systemd-nspawn 容器中 | 每个用户长期一台，数据持续备份 | 在虚拟机里的容器内 | 容器外的服务保管，agent 只拿到替身令牌；出网经 Sentinel 审批时换成真凭据 |
| xAI Grok Bot | 每个账户一台 Firecracker 微虚拟机，由 Cursor 托管 | 账户下所有 Bot 共用一台，空闲休眠 | 未披露（推断在服务端） | OAuth 令牌留在后端，密码按引用填写 |
| Manus | 任务沙箱（早期用 E2B 的 Firecracker）；另有每个用户一台的 Cloud Computer | 任务沙箱休眠、到期回收；Cloud Computer 全天运行 | 未披露 | 任务用的 API 令牌在沙箱里 |
| Genspark | 每个项目一台虚拟机（E2B）；Claw 每个用户一台 | 项目机是临时的；Claw 全天运行 | Claw 跑在云电脑上 | 登录会话留在云电脑上 |
| Perplexity Computer | 每个任务一台 Firecracker 微虚拟机（自研的 SPACE，已开源） | 会话可以暂停、恢复、分叉，频繁做快照 | 未披露 | 不进沙箱，在网络层注入或由浏览器代填 |
| 扣子 | 每个用户一台独享云电脑（Ubuntu） | 常驻，按天计费 | OpenClaw、Claude Code 等整个跑在里面 | 官方建议给 agent 注册专用账号 |
| Claude Managed Agents | 每个会话一个 Linux 容器 | 用完可换 | 在 Anthropic 服务器上，沙箱里只有 bash 和文件工具 | 不进沙箱，占位符在出站时换成真值 |
| Claude Code 网页版 | 每个会话一台虚拟机 | 空闲暂停，之后可能回收 | 在虚拟机里 | 由代理在虚拟机外附加 |
| Codex cloud（现行版） | 每个任务一台虚拟机 | 状态最多保留 7 天 | 未说明 | 占位符，由代理换成真值 |
| Google ACE | 每个会话一台单租户微虚拟机（Cloud Hypervisor） | 空闲马上存检查点，工作区在持久盘上 | 完全在沙箱外 | 沙箱里没有密钥，由出口网关注入 |
| Windows 365 for Agents | 从池里借出的 Windows 虚拟机 | 用完重置、放回池里 | 在外，经每个会话的 MCP 端点操作 | agent 用独立身份，会话结束时销毁凭据 |
| OpenClaw | Docker 容器（沙箱默认关闭） | 每个 agent 一个，空闲 15 分钟停掉，下一轮再起 | 宿主上 | 留在宿主，不挂进容器 |
| Hermes Agent | Docker 容器（官方的生产建议） | 一个持久容器，跨会话、跨重启复用 | 宿主上 | 不挂进容器；名字含 KEY 等的环境变量剥掉 |

细节和出处见第 3 至 6 节。

### 1.2 共同做法和差异

1. **两种形态并存。** 个人 agent 在 2026 年普遍给每个用户（或每个 agent）一台长期保留、全天运行的电脑：dots、Muse、Grok Bot、Manus Cloud Computer、Genspark Claw、扣子。编程、企业和开发者平台多数是每个任务或会话一台，用完丢弃或重置：Codex cloud、Claude Code 网页版、Managed Agents、Jules、Gemini Tasks、Windows 365 for Agents。Manus、Genspark 两种都有。
2. **"长期保留"一般是持久盘加快照、按需起停，不是一台不关的机器。** OpenAI 工程师的演讲：增量块快照存到对象存储，恢复磁盘、不恢复进程内存（4.1 节）。Grok Bot、Sprites 空闲休眠；E2B 暂停时连内存一起保存。文件和浏览器登录普遍保留，进程一般不保留。装过的软件有的保留（dots、Manus Cloud Computer），有的在重建时丢掉（Grok Bot）；OpenClaw、Hermes 要求把软件烘进镜像。
3. **agent 循环多数在电脑外面，电脑里只跑一个执行器。** 例子：OpenAI Agents API 的 `codex exec-server`、Google ACE、Windows 365 for Agents 的 MCP 端点、Managed Agents、OpenClaw、Hermes。Claude Cowork 本地版专门把循环从虚拟机挪到了宿主机，理由是虚拟机起不来时 Claude 仍能回应用户。放在电脑里的有 Muse、Genspark Claw、扣子上的 OpenClaw、Agent Zero、OpenHands V1、Claude Code 网页版、旧版 Codex cloud；其中 Muse 把凭据和出站审批放在 agent 所在容器的外面。
4. **密钥普遍不交给执行环境里的代码。** 做法有四种：
   - 出口代理把占位符换成真值：Managed Agents、Codex、Claude Code 网页版、E2B、Daytona、Modal、Vercel、Sprites、Cloudflare、Kimi、腾讯 CubeSandbox；
   - 出口网关注入：Google ACE；
   - 填表不经过模型：dots、Grok Bot、Copilot Studio；
   - 替身令牌：Muse。

   例外：Manus 的任务沙箱里有任务用的 API 令牌；computer use 参考实现把 API key 经环境变量放进容器；Agent Zero 的密钥文件和命令在同一个容器里（推断）；dots 的文档承认暴露给云电脑上代码的 token 和 cookie 能被读到。
5. **隔离强度。** 商业平台公开的都是虚拟机级（Firecracker、Cloud Hypervisor、专属虚拟机）或 gVisor。单用户自托管的 OpenClaw、Hermes 用 Docker 容器；Daytona 默认用容器。Claude Code 本地只给 shell 命令套 bubblewrap，读写编辑工具不在沙箱里，官方称"not a complete isolation boundary"。
6. **网络。** 面向消费者的默认多半放开（Grok Bot、ChatGPT Work 实测）；面向开发者的默认收紧（OpenClaw 默认断网，旧版 Codex 的 agent 阶段默认断网，Claude Code 网页版默认白名单，Cloudflare Sandbox 默认不能出网）。明说屏蔽元数据服务的只有 Google 的 Agent Platform Sandbox 和 ACE，以及 Claude Code 本地的代理（拒绝链路本地地址）；其他大多没提。
7. **兜底。** 用户能实时看、能接管；登录、验证码、支付交给人；敏感操作先确认；各家都承认提示注入没有解决。不少产品可以让 agent 用用户自己的电脑（dots、Grok Bot、Manus、Perplexity、Kimi、扣子、Copilot Studio），默认不连，或者每次都问。

---

## 2. 隔离技术的几档

| 档 | 原理 | 内核 | 启动 | 例子 |
|---|---|---|---|---|
| 进程级沙箱 | 用 Linux 的命名空间等内核功能，给进程造一个只看得到指定文件和进程的视图（bubblewrap）；或者按路径限制访问（Landlock、macOS 的 Seatbelt） | 和宿主共用 | 毫秒级 | Claude Code、Codex 在本机执行命令；Flatpak |
| 容器 | 同样用命名空间，另加资源限额、镜像和管理程序 | 和宿主共用 | 约 1 秒；Daytona 称不到 90 毫秒 | OpenClaw、Hermes、Daytona 默认 |
| 用户态内核 | 系统调用先交给一个用户态的"内核"处理（gVisor） | 中间隔一层 | 和容器相近 | Modal、Google Agent Platform Sandbox |
| 微虚拟机、虚拟机 | 每个沙箱一台精简的虚拟机，有自己的内核 | 分开 | Firecracker 官方称最快 125 毫秒；E2B 从快照加载约 80 毫秒 | E2B、Vercel、Fly、Perplexity SPACE、Google ACE、腾讯 CubeSandbox、阿里云 Agent Sandbox |

- bubblewrap：Debian 的手册称它是"unprivileged low-level sandboxing tool"（[bwrap 手册](https://manpages.debian.org/unstable/bubblewrap/bwrap.1.en.html)）。Flatpak 用它运行应用。Arch Wiki 提醒它只提供命名空间、seccomp 等零件，默认不是完整的沙箱（[Arch Wiki](https://wiki.archlinux.org/title/Bubblewrap)）。
- gVisor：在用户态实现一个"应用内核"，拦截程序的系统调用（[gVisor 文档](https://gvisor.dev/docs)）；只实现了一部分 Linux 系统调用，有的程序跑不了（[Vercel 的介绍](https://vercel.com/i/what-is-gvisor)）。Modal 说 gVisor 从一开始就是它的主要容器运行时（[Modal 博客](https://modal.com/blog/modal-gvisor-maintainer)）。
- Firecracker：AWS 2018 年发布时称最快 125 毫秒启动、每台微虚拟机约 5 MiB 开销，是厂商给的最好情况；AWS Lambda 和 Fargate 用它（[AWS 开源博客](https://aws.amazon.com/blogs/opensource/firecracker-open-source-secure-fast-microvm-serverless)）。
- Claude Code 的沙箱在 Linux 和 WSL2 上依赖 bubblewrap 和 socat，原生 Windows 不支持（[官方](https://code.claude.com/docs/en/sandboxing)）。Codex 在 Linux 和 WSL2 上要先装 bubblewrap（[官方](https://developers.openai.com/codex/concepts/sandboxing)）；更早的 Linux 沙箱用 Landlock 加 seccomp（[二手 Simon Willison 2025-11-09](https://simonwillison.net/2025/Nov/9/codex-sandbox-investigation/)）。
- Ubuntu 24.04 用 AppArmor 限制普通程序创建用户命名空间，bubblewrap 会报 `setting up uid map: Permission denied`（[Coker 2024-04-24](https://etbe.coker.com.au/2024/04/24/ubuntu-24-04-bubblewrap/)、[Launchpad #2046844](https://bugs.launchpad.net/ubuntu/+source/guix/+bug/2046844/comments/112)）。办法有两种：
  - 启用给 bwrap 的 AppArmor 配置。据一个 VS Code 的 issue，25.04 起从软件源装 bubblewrap 就能直接用（[VS Code #316046](https://github.com/microsoft/vscode/issues/316046)）；
  - 用 `kernel.apparmor_restrict_unprivileged_userns=0` 整个关掉限制，影响整台机器。
- 本地核实（在 WSL2 的 Ubuntu-24.04 里查看软件包，apparmor 4.0.1）：
  - apparmor 软件包自带给 podman、rootlesskit、crun、runc、buildah 的配置，允许它们创建用户命名空间（`userns`），另有 slirp4netns、lxc、ch-run 的配置。
  - 给 bubblewrap 的 `bwrap-userns-restrict` 只在 apparmor-profiles 软件包的 extra-profiles 里，默认不启用。它允许 bwrap 创建用户命名空间，bwrap 启动的程序进入 `unpriv_bwrap`，拒绝所有特权（`audit deny capability`）。
  - WSL2 的内核没开 AppArmor，以上只核实了配置文件，没有核实实际效果。
- 嵌套虚拟化：阿里云的文档只说弹性裸金属支持嵌套虚拟化（[阿里云](https://help.aliyun.com/zh/ecs/user-guide/elastic-bare-metal-server-overview)），没找到支持它的普通实例规格清单。

---

## 3. 个人 agent

### 3.1 OpenAI dots（2026-09-29 发布）

- 电脑：每个 dot 有自己的云电脑和浏览器（[官方](https://openai.com/index/introducing-dots/)），和 ChatGPT Work 用同一套设施，可以把任务派给 Work 或 Codex（[官方](https://learn.chatgpt.com/docs/enterprise/dots-security)）。类型和规格官方未披露。有人实测为 Debian 13、9 vCPU、约 10 GB 内存、约 31 GB 磁盘、没有 sudo（[二手 2026-10-13，实测者未署名](https://smartscope.blog/en/blog/openai-dots-vm-specs-sudo-access-grok-bot-2026/)）。
- 生命周期和保留：
  - 电脑和 dot 同时存在；删掉 dot 后 30 天内清除磁盘、浏览器状态和快照；快照跨会话保存（官方 dots-security）。
  - 保留文件、软件和浏览器会话（[官方](https://learn.chatgpt.com/docs/dots/computers-and-apps)）；dot 自己决定暂停和唤醒（[官方](https://learn.chatgpt.com/docs/dots.md)）。
  - 没查到重置或回滚的入口。
- 循环：由 OpenAI 云端协调（[官方](https://learn.chatgpt.com/docs/enterprise/cloud-local-access)）。有用户报错里出现"exec-server … Root executor preparation for your dot failed"（[二手 2026-10-30](https://community.openai.com/t/dot-cloud-computer-unavailable-since-october-29-root-executor-preparation-fails/1411226)），推断循环在电脑外，电脑里跑执行器。
- 凭据：插件凭据在后端处理；网站密码经私密表单直接送进浏览器，模型看不到；用已保存的密码要用户确认。官方提醒：暴露给云电脑上代码的 token 和 cookie 能被读到（官方 dots-security）。
- 网络：管理员可以分别关掉浏览器、代码联网和桌面操作；浏览器的域名规则还在开发；默认设置和元数据未披露（官方 dots-security）。
- 其他：
  - 用户可以打开查看、接管；可以授权 dot 用用户自己的电脑，默认不连（官方）。
  - 写操作先过自动审查，agent 关不掉这一步；后台主动调研只用只读工具（官方）。
  - Pro、Business Premium 含一个 dot（官方）。

### 3.2 Meta Muse（2026-09-08 发布）

- 电脑：每个用户一台隔离的 Linux 虚拟机，带 Chromium 浏览器。agent 跑在虚拟机里的 systemd-nspawn 容器中，容器用 Debian 根文件系统，容器里的 root 只对应宿主上的普通用户；虚拟化技术和规格未披露（[官方安全博客](https://muse.ai/blog/security-and-safety-for-ai-agents-our-approach-with-muse)）。二手称整机是 Ubuntu（[The Decoder 2026-09-25](https://the-decoder.com/metas-muse-agent-gives-every-user-a-full-cloud-computer-running-ubuntu-linux/)）。
- 生命周期和保留：
  - 每个用户长期一台，数据和凭据都在里面；关掉 App 后按计划和事件继续工作（[官方公告](https://about.fb.com/news/2026/09/introducing-muse-personal-ai-agent/)）。
  - 虚拟机的数据持续备份，可以恢复（官方安全博客）。
  - 重置会永久删除聊天、任务、文件和记忆（[官方帮助中心](https://www.meta.com/help/superintelligence/947796291517569/)，抓不到正文，内容来自搜索摘要）。
- 循环：核心 harness 在虚拟机里；调用模型经受限代理发到虚拟机外；工具经 Unix 套接字把参数和文件描述符交给沙箱里的 worker，并校验对端身份（官方安全博客）。
- 凭据：虚拟机里的 authd 保管凭据（包括 OAuth 令牌），agent 只拿到替身令牌，出网时由 Sentinel 换成真凭据（官方安全博客、官方公告）。购物用一次性卡号（官方公告）。
- 网络：Sentinel 是同一台机器上、另一个安全域里的独立 agent，管所有出站请求和连接器动作。它在 L4、L7 两层判断，按用户给每个连接器设的策略放行、拒绝或询问；进程读过用户数据后就不能再自动放行（官方安全博客）。
- 其他：
  - 用户能看浏览器、随时接管；发邮件、购物前先问用户。
  - 外部内容标为不可信，再用分类器和模型训练防提示注入；官方承认这个问题仍未解决。
  - 计划推出 Muse Confidential VM，整台机器用只有用户持有的密钥加密（官方）。
  - 大部分功能免费（官方公告）。

### 3.3 xAI Grok Bot（2026-08-11 发布）

- 电脑：每个账户一台持久云电脑，带浏览器、命令行和文件系统（[官方](https://docs.grok.com/grok-bot/computer-and-apps)）；是 Firecracker 微虚拟机，用户之间硬件隔离（[官方 Security FAQ](https://docs.grok.com/grok-bot/security-faq)）；运行在 Cursor 托管的云电脑上（[官方 Security](https://docs.grok.com/grok-bot/security)）。系统和规格未披露。
- 生命周期和保留：
  - 账户下所有 Bot 共用这台电脑；官方原话是不要把不同的 Bot 当作安全边界（[官方](https://docs.grok.com/grok-bot/approvals-security-and-privacy)）。关掉 App 也不停，空闲时休眠（官方）。
  - 持久盘保留 /workspace、浏览器会话和登录、命令行凭据；装过的软件在整机更新、恢复、重置时清掉；"重置"是用保存的数据重建一台；用户不能自己做时间点恢复（官方 computer-and-apps、Security）。
- 循环：请求先到 Cursor 的服务器，再到云电脑上执行；重建电脑时，进行到一半的回合在新机器上接着跑（官方 Security、[官方 Manage computers](https://docs.grok.com/grok-bot/computers)）。对话历史存在电脑外。循环在哪里官方没明说，推断在服务端。
- 凭据：连接器的 OAuth 令牌不放在电脑上；登录依次用 Vault、1Password、安全表单，模型都看不到密码（官方 Security）。例外：在 App 聊天里，Bot 能看到已保存的银行卡号和安全码（[官方 Vault](https://docs.grok.com/grok-bot/vault)）。
- 网络：
  - 没设策略就全部放行，用共享出口 IP；网络策略只有企业版能设。
  - 黑名单按主机名匹配，直接访问 IP 能绕过，官方称"尽力而为，不是安全边界"（官方 Security、Security FAQ）。
  - 可以改成经用户自己的电脑出网（[官方 FAQ](https://docs.grok.com/grok-bot/faq)）。
- 其他：
  - 可以实时看、接管；在用户自己的电脑上执行命令，默认每次都问。
  - 每个动作由一个独立的审查模型决定放行、审批还是拒绝；外部内容标为不可信（官方）。
  - 官方定价页（2026-12-09 查看）：Premium、Super、Ultra 含 Bot，按周计额度（[官方](https://grok.com/pricing)）。

### 3.4 Manus

- 电脑：
  - 早期用 E2B 的 Firecracker 微虚拟机。E2B 称 Manus 每个用户一个实例，在自己的机器上自托管 E2B（[E2B 官方案例 2025-05](https://e2b.dev/blog/how-manus-uses-e2b-to-provide-agents-with-virtual-computers)，原文抓不到，内容来自搜索摘录和转载页）。
  - 现在官方只说"每个任务一台完全隔离的云虚拟机"，是否仍用 E2B 未披露（[官方博客 2026-01-14](https://www.manus.im/blog/manus-sandbox)）。
  - 2026 年新增每个用户一台全天运行的 Cloud Computer，Ubuntu，只有命令行，没有图形界面（[官方帮助 2026-06-05](https://help.manus.im/en/articles/15392111-what-is-the-cloud-computer)）。用哪种由 Manus 按任务决定（官方帮助）。
- 生命周期和保留：
  - 任务沙箱空闲时休眠，连续休眠 7 天（免费）或 21 天（Pro）后回收；回收后只恢复交付物和附件；出错时自动换新沙箱（官方博客 2026-01-14）。
  - Cloud Computer 保留文件、装过的工具和进程，没提快照；退订 30 天内不续就删除（[官方功能页](https://manus.im/features/cloud-computer)）。
- 凭据：沙箱里存着任务用的 API 令牌；沙箱内读不到会话和账户数据（官方博客）。云端浏览器可以预先登录，供之后的任务用，官方说不存密码（[官方](https://manus.im/docs/features/cloud-browser)）。
- 其他：
  - 遇到验证码、两步验证时，提示用户接管。
  - 浏览器扩展让 agent 用本机浏览器的登录态；桌面端可以在用户电脑上执行命令，逐条批准，也可以设成始终允许（官方）。
  - Cloud Computer 两档：2 vCPU/4 GB 每月 30 美元，2 vCPU/8 GB 每月 50 美元（[官方帮助 2026-09-23](https://help.manus.im/en/articles/15392078-understanding-cloud-computer-plans-and-billing)）。

### 3.5 Genspark

- 新版 Super Agent：每个项目一台全新的云电脑（虚拟机），空闲时休眠，单次最多运行 2 小时，属于临时机，回收后只剩已交付的文件（[官方帮助](https://www.genspark.ai/helpcenter/super-agent)）。E2B 称 Genspark 的 agent 跑在它的 Firecracker 微虚拟机上（[E2B 官方案例](https://e2b.dev/blog/genspark)）。
- Claw（2026-03 推出，[二手 SiliconANGLE 2026-03-12](https://siliconangle.com/2026/03/12/genspark-launches-claw-ai-assistant-secure-alternative-open-agent-platforms-openclaw/)）（[官方帮助](https://www.genspark.ai/helpcenter/genspark-claw)）：
  - 每个用户一台专属云电脑，全天运行，空闲时不耗积分；Claw 直接运行在这台云电脑上。
  - 保留文件、登录会话和对话；可以强制重启或删除整台机器，没提快照。
  - 用户经远程桌面里的浏览器登录各项服务，会话留在云电脑上；有固定 IP。
- 云电脑三档：2 vCPU/4 GB、2 vCPU/8 GB、4 vCPU/16 GB，按月另收费（[官方帮助 2026-12-04](https://www.genspark.ai/helpcenter/membership-plans)）。

### 3.6 Perplexity

- Comet 是装在用户电脑上的浏览器，登录态和密码都存在本机（[官方帮助](https://www.perplexity.ai/help-center/comet/en/articles/11740986-local-data-device-storage)）。
- Computer（2026-02 推出）：每个任务一台云沙箱，底层的 SPACE 用 Firecracker 微虚拟机（[官方博客 2026-07-15](https://www.perplexity.ai/hub/blog/secure-sandboxes-for-agents)），2026-10 开源（[官方 2026-10-15](https://perplexity.ai/hub/blog/open-sourcing-space)）。官方工程博客（[2026-07-15](https://www.perplexity.ai/hub/blog/making-space-secure-and-efficient-runtimes-for-long-running-agents)）的说法：
  - 会话可以暂停、恢复、分叉，能持续几个月。
  - 频繁做磁盘快照，再加整机快照，可以回滚，也可以换一台机器恢复。
  - 虚拟机里的守护进程经私有通道和宿主通信。
  - 凭据不进沙箱，在网络层注入，或由浏览器代填；所有出站流量经过网络网关，按策略放行。
- 沙箱里的文件闲置 30 天后过期（[官方帮助](https://www.perplexity.ai/help-center/en/articles/13837784-what-is-computer)）。
- Personal Computer 运行在用户自己的 Mac 或 Windows 上（[官方帮助](https://www.perplexity.ai/help-center/en/articles/14659663-what-is-personal-computer)）。

### 3.7 国内

- **扣子**：
  - 每个用户默认一台独享云电脑（Ubuntu，2C4G 到 8C16G），另有安卓云手机（[官方](https://docs.coze.cn/cozespace_device)）。隔离技术没查到。
  - 常驻，从创建到删除按天计费（云电脑 0.3 元/CU/天），欠费 7 天后释放（[官方](https://docs.coze.cn/coze_pro_cloud_device_fee)）。设备改派给别人时才清空文件和软件，推断平时都保留；不能换系统，未见快照（[官方 FAQ](https://docs.coze.cn/cozespace_coze_app_faq)）。
  - 扣子原生的 agent，以及 OpenClaw、Claude Code、Codex CLI 等云端 agent，直接跑在云电脑里（官方、[二手 DoNews 2026-06-01](https://www.donews.com/news/detail/4/6578121.html)）。
  - 官方建议给 agent 注册专用账号；云电脑不能访问海外网站，禁止装代理和 VPN（官方 FAQ）。
- **Kimi**：
  - Agent 模式（2025-09 以 OK Computer 的名义推出）按任务分配阿里云 ACS Agent Sandbox（微虚拟机），沙箱能休眠并保留内存（[二手：阿里云博客 2026-03-12](https://www.alibabacloud.com/blog/deep-dive-how-kimis-ai-agent-runs-on-alibaba-cloud_602942)）。
  - 开发者 API Hosted Agents（官方：[沙箱](https://platform.kimi.ai/docs/hosted-agents/sandbox-reference.md)、[自托管](https://platform.kimi.ai/docs/hosted-agents/self-hosted-environments.md)、[Vault](https://platform.kimi.ai/docs/hosted-agents/vaults.md)）：
    - 沙箱是 Debian 13、2 核、4 GB 内存、20 GB 磁盘；工作目录同步到持久区，实例重建后重新挂载。
    - 循环在平台上，工具派给沙箱，或者派给用户自托管的 worker（worker 只需出站连接）。
    - Vault 只往沙箱里放占位符，请求发往允许的主机时才换成真值。
- **智谱 AutoGLM**：
  - 2.0 版（2025-08）给每个用户一部安卓云手机和一台 Linux 云电脑；登录、支付由用户接管（[二手：虎嗅 2025-08-20](https://m.huxiu.com/article/4714821.html)）。
  - 开发者 API Managed Agents（官方：[沙箱](https://docs.bigmodel.cn/cn/managed-agents/sandbox-reference)、[环境](https://docs.bigmodel.cn/cn/managed-agents/cloud-environment.md)）：
    - 沙箱是 Ubuntu 24.04，以 root 运行；工作区靠检查点恢复；镜像不含密钥。
    - 默认不限主机，只开 80、443 端口，可以改成白名单。
- **MiniMax**：
  - MaxClaw（2026-02，托管的 OpenClaw）和 MaxHermes（2026-04）常驻云端，经飞书等渠道 7×24 响应（[二手：凤凰网 2026-04-16](https://tech.ifeng.com/c/8sMegeB2jH1)、[二手：Analytics Vidhya 2026-03-13](https://www.analyticsvidhya.com/blog/2026/03/maxclaw-cloud-ai-agent-for-autonomous-workflows/)）。
  - 阿里云称两者都用它的 Agent Sandbox（[二手：机器之心转述阿里云 2026-09-28](https://i.ifeng.com/c/8wn8AovQnkX)）。推断 OpenClaw、Hermes 整个跑在云沙箱里。
- **百度红手指 Operator**：云端的虚拟安卓手机，预装 OpenClaw，agent 在云手机里运行；登录和支付由用户接管（[二手：科技日报 2026-03-12](https://www.stdaily.com/web/gdxw/2026-03/12/content_484516.html)、[二手：钛媒体 2026-03-15](https://www.tmtpost.com/7914755.html)）。

---

## 4. 大厂的任务型和企业型产品

### 4.1 OpenAI

- **ChatGPT Work**：ChatGPT agent（2025-07）已下线，由 ChatGPT Work（2026-07-09）取代（[官方](https://help.openai.com/en/articles/11752874-chatgpt-agent)、[官方](https://openai.com/index/chatgpt-for-your-most-ambitious-work/)）。
  - 官方（[Work 云端安全](https://learn.chatgpt.com/docs/enterprise/chatgpt-work-cloud-security)）：
    - Work 运行在"VM 支撑的沙箱"里；不是每个任务都开新容器，客户也不独占物理机。
    - 可以跨任务复用环境，也可以换一个环境但保留状态。
    - 用 Codex 的执行框架和云端编排器；代码联网单独设策略。
  - 实测（二手）：
    - 是微虚拟机，Pro 8 CPU、20 GB 内存、64 GB 磁盘；工作区在持久存储里，需要时恢复到新的微虚拟机；浏览器单独托管，不在这台电脑上（[latent.space 2026-08-04](https://latent.space/p/unpacking-chatgpt-work)）。
    - 默认联网全开，可以设域名白名单（[Simon Willison 2026-08-30](https://simonwillison.net/2026/Aug/30/understanding-chatgpt-work/)）。
  - 遇到登录页就暂停，由用户自己输入（[官方](https://learn.chatgpt.com/docs/browser)）。
- **Codex cloud**：
  - 旧版（Legacy）：
    - 每个任务一个容器，用 universal 镜像（参考 Dockerfile 基于 ubuntu:24.04），容器缓存最多 12 小时（[官方](https://learn.chatgpt.com/docs/environments/cloud-environment)、[官方仓库](https://github.com/openai/codex-universal)）。
    - secrets 只给 setup 脚本用，进入 agent 阶段前移除；agent 阶段默认断网，可以设白名单（[官方](https://learn.chatgpt.com/docs/cloud/internet-access)）。
    - worker 在容器里启动 App Server，循环在容器内，经 stdio 上的 JSON-RPC 和外部通信（[官方 2026-02-04](https://openai.com/index/unlocking-the-codex-harness)）。
  - 现行版（[官方](https://learn.chatgpt.com/docs/environments/cloud-environments)）：
    - 每个任务一台虚拟机：Plus 2 vCPU、8 GiB 内存、8 GiB 磁盘；Pro 等 4 vCPU、16 GiB、32 GiB。
    - 状态在最后一次交互后最多保留 7 天；新任务从环境发布时准备好的文件系统开始。
    - "网络密钥"只给程序一个占位符，由代理在放行的 HTTPS 请求里换成真值；还支持用 OIDC 拿短期凭据。
    - 网络二选一：全开，或者只放行包管理器加自定义域名。可以 SSH 进虚拟机。
- **Agents API**（2026-09-10）：用支撑 Codex 和 ChatGPT 的同一套沙箱设施，Codex harness 由 OpenAI 运行（[官方](https://openai.com/index/introducing-the-agents-API/)）。
  - 托管沙箱是 Linux，1、2、4 vCPU 三档，闲置 1 小时可能被删（[官方](https://developers.openai.com/api/docs/guides/agents-api/environments/openai-hosted)）。
  - 自托管时在环境里运行 `codex exec-server`，由它主动经 WebSocket 连回 OpenAI；应用的 API 密钥不放进沙箱（[官方](https://developers.openai.com/api/docs/guides/agents-api/environments/self-hosted)）。
- **沙箱云**：一位 OpenAI 工程师在 AI Engineer World's Fair 2026 的演讲（[一手演讲](https://ai.engineer/talks/OqM67QG_Ikk-from-fork-fleet-designing-agent-sandbox-cloud)）：
  - 直接用微虚拟机（Cloud Hypervisor）。
  - 磁盘写时复制，增量块快照存到对象存储，可以在任意节点恢复磁盘，但不恢复进程内存。
  - 由宿主侧控制虚拟机，虚拟机里的 PID 1 跑一个 API 服务。
- 官方明说的共用关系：dots 用 Work 的设施；Work 和 Codex 共用执行、隔离和权限机制（[官方](https://learn.chatgpt.com/docs/enterprise/chatgpt-work-overview)）。

### 4.2 Anthropic

- **Claude Managed Agents**（Beta）：
  - 每个 session 一个隔离的 Linux 容器（Ubuntu 24.04，内存最多 8 GB，磁盘最多 10 GB）；用 gVisor 还是虚拟机，官方未披露（[官方](https://platform.claude.com/docs/en/managed-agents/environments)、[官方](https://platform.claude.com/docs/en/managed-agents/cloud-sandboxes-reference)）。
  - 工程文章《Scaling Managed Agents》（[官方 2026-04-08](https://www.anthropic.com/engineering/managed-agents)）：
    - 大脑（模型和 harness）不保存状态，崩溃后用 `wake(sessionId)` 读回事件日志接着跑。
    - 手统一成 `execute(name, input) → string`；session 是放在 harness 外面、只追加的事件日志。
    - 容器按"用完可换"对待：坏了就作为工具调用错误交给 Claude，要重试就新建一个。
    - 凭据从结构上就进不了沙箱：Git token 只在初始化时用来 clone；MCP 调用走专用代理，代理凭 session token 去 vault 取凭据。
  - 循环和 web_search、web_fetch 在 Anthropic 的服务器上，bash 和文件工具在沙箱里（[官方](https://platform.claude.com/docs/en/managed-agents/secure-deployment-risks)）。
  - 环境变量类的凭据在沙箱里是占位符，出站时才换成真值（[官方](https://platform.claude.com/docs/en/managed-agents/vaults)）。
  - 可以把沙箱放在自己的机器上：那台机器上的 worker 只需能出站访问 HTTPS，轮询领取任务、在本地执行、把结果传回去（[官方](https://platform.claude.com/docs/en/managed-agents/self-hosted-sandboxes)）。
  - 网络：经 API 创建时默认 unrestricted（只挡一份通用黑名单），Console 里默认 limited（白名单）。官方原话："Model behavior is not a security control"（官方 environments）。
  - 运行时费 0.08 美元/session·小时，只在运行状态计时（[官方](https://platform.claude.com/docs/en/about-claude/pricing)）。
- **Claude Code 网页版**（[官方](https://code.claude.com/docs/en/cloud-environments)、[官方](https://code.claude.com/docs/en/claude-code-on-the-web)、[官方](https://code.claude.com/docs/en/security)）：
  - 每个会话一台全新的 Anthropic 托管虚拟机，Ubuntu 24.04，约 4 vCPU、16 GB 内存、30 GB 磁盘。
  - 空闲几分钟后虚拟机暂停，文件保留；之后可能被回收，回收后只恢复对话，后台命令和子代理不恢复。
  - setup 脚本跑完后，文件系统快照当缓存，约 7 天过期；快照只存文件，不存进程。
  - Claude Code 本身跑在虚拟机里。
  - GitHub 凭据不进虚拟机；其他 API key 存成 network secret，由代理在请求离开虚拟机之后附加。
  - 网络三档：None、Limited（默认）、Full；所有出站流量都经过安全代理。
- **Claude Cowork**：
  - 本地版（[官方工程博客 2026-05-25](https://www.anthropic.com/engineering/how-we-contain-claude)）：
    - 是 Linux 虚拟机，macOS 上用 Apple Virtualization，Windows 上用 HCS。
    - 原先整个跑在虚拟机里，后来把 agent 循环移到宿主机，代码执行仍留在虚拟机里，理由是虚拟机启动失败时 Claude 仍能回应用户。
    - 凭据留在宿主机的钥匙串里，虚拟机只拿到会话级的降权 token。
  - 2026-10-06 起，Pro、Max、Ultra 的新任务一律在云端跑（[官方帮助](https://support.claude.com/en/articles/15520349)）。云端每个需要执行环境的对话一台 Anthropic 托管的虚拟机；空闲几分钟停机，停机时磁盘存成加密快照；环境从创建起 30 天后过期（[官方帮助](https://support.claude.com/en/articles/18342806)）。
  - 官方原话："Isolation limits where Claude's code runs. It doesn't limit what Claude reads or does."（[官方帮助](https://support.claude.com/en/articles/13364135)）。
- **computer use 参考实现**：一个 Docker 容器（ubuntu:22.04，用 Xvfb 做虚拟显示）；agent 循环和被控制的桌面在同一个容器里；API key 经环境变量传进容器（[官方仓库](https://github.com/anthropics/claude-quickstarts/tree/main/computer-use-demo)）。
- **Claude Code 本地沙箱**（[官方](https://code.claude.com/docs/en/sandboxing)）：
  - 只管 shell 命令和它们的子进程。Read、Edit、Write、WebFetch、MCP、hooks 都在沙箱外，只受权限规则约束，比如 denyRead 挡不住 Read 工具。
  - macOS 用 Seatbelt，Linux 和 WSL2 用 bubblewrap，原生 Windows 不套沙箱。
  - 文件系统：默认能写工作目录和临时目录，能读整台电脑。
  - 网络：一律经本机代理，允许的域名一开始为空；代理拒绝回环和链路本地地址（含 169.254.169.254），私网地址可以访问。
  - 官方原话："not a complete isolation boundary"。
  - 沙箱起不来时，默认警告后不隔离照常执行；设 `sandbox.failIfUnavailable` 才改成失败（[官方文档](https://code.claude.com/docs/ru/sandboxing)，内容来自搜索摘要）。
- 帮助中心另有一篇参考设计：每个 agent 一台 Kata 加 Firecracker 的微虚拟机，凭据由沙箱外的代理加上，agent 不能上网（[官方帮助](https://support.claude.com/en/articles/17316105)）。

### 4.3 Google

- **Jules**：每个任务一台短命的虚拟机（Ubuntu，20 GB 磁盘）；setup 脚本跑成功后存一份快照，同一仓库之后的任务直接用；默认能上网。2026-11-11 起只读，2026-12-31 关停（[官方](https://jules.google/docs/environment/)、[官方更新日志](https://jules.google/docs/changelog)）。
- **Gemini Tasks**（沿革：Project Mariner → Gemini Agent → Gemini Spark → Tasks）：
  - 企业版的介绍称每个任务在一台全新、严格隔离、用完即弃的虚拟机里执行（[官方 2026-05-19](https://cloud.google.com/blog/products/ai-machine-learning/innovations-from-google-io-26-on-google-cloud)）。
  - 远程浏览器的 cookie 和"远程电脑"上的代码执行数据跨任务保存，不活跃一段时间后自动删除；可以实时看、接管，也可以改用用户本机的 Chrome（[官方帮助](https://support.google.com/gemini/answer/16596215)）。
- **Agent Platform Sandbox**：gVisor 隔离的容器，TTL 7 到 14 天；模板默认不能上网，开了网也屏蔽内网网段和元数据服务；沙箱不继承 agent 的身份（[官方](https://docs.cloud.google.com/gemini-enterprise-agent-platform/scale/sandbox)）。
- **Agent Compute Engine（ACE）**：官方说"未来几个月"出预览版，已经在支撑 Gemini 和 Antigravity（[官方 2026-10-22](https://cloud.google.com/blog/topics/ai-infrastructure/introducing-agent-compute-engine-and-expanded-agent-governance)、[官方 2026-10-22](https://cloud.google.com/blog/topics/ai-infrastructure/agent-compute-engine-deep-dive)）：
  - 每个会话一台单租户微虚拟机（Cloud Hypervisor，有独立内核和 root）。
  - 空闲时立即存检查点；每台挂一块 Hyperdisk，只持久保存工作区和产出。
  - 沙箱里不放任何密钥，访问不到元数据服务；凭据由出口网关在请求发出时换上去。
  - 没有常规网卡，流量只走 vsock，可以设域名白名单。
  - harness 完全在沙箱外面。

### 4.4 Microsoft

- **Windows 365 for Agents**（2026-06 正式发布）（官方：[会话生命周期](https://learn.microsoft.com/en-us/windows-365/agents/agent-session-lifecycle)、[架构](https://learn.microsoft.com/en-us/windows-365/agents/architecture-overview)、[安全](https://learn.microsoft.com/en-us/windows-365/agents/security-overview)、[价格](https://learn.microsoft.com/en-us/windows-365/agents/pricing-paygo-always-available)）：
  - 管理员建一个非持久的 Cloud PC 池，agent 经 API 借出一台，用完重置、放回池里；30 分钟没有 MCP 调用就自动回收。
  - 会话中途断了，里面的状态就没了，官方要求自己定期存到外部。
  - 编排程序调用每个会话专属的 MCP 端点，经中继转给机器里的客户端。
  - agent 用独立的 Entra 账号，会话结束时所有凭据和令牌都销毁。
  - 美国按用量收费，每小时 0.40 美元。
- **Copilot Studio computer use**：执行的机器三选一：微软托管的浏览器、Cloud PC 池、装了 Power Automate for desktop 的用户自己的 Windows 电脑（[官方](https://learn.microsoft.com/en-us/microsoft-copilot-studio/configure-where-computer-use-runs)）。网站和应用的密码存在加密存储或 Key Vault 里，由系统代填，"从不暴露给模型"（[官方](https://learn.microsoft.com/en-us/microsoft-copilot-studio/computer-use)）。
- **Researcher Computer Use**：每个对话一个用完即弃的沙箱，是 Windows 365 for Agents 虚拟机上跑的 Linux 容器。与内网和用户设备隔离；所有出站流量经过代理，由分类器判断域名和请求是否与当前任务相关。用户凭据不进出沙箱，登录由用户接管（[官方](https://learn.microsoft.com/en-us/copilot/manage/researcher-agent-computer-use)、[官方 FAQ](https://learn.microsoft.com/en-us/copilot/manage/researcher-agent-computer-use-faq)）。

---

## 5. 开源、可自托管的 agent

### 5.1 OpenClaw（npm 2026.12.6）

- 后端：沙箱默认关闭，工具直接在宿主执行；官方示例用 `mode: non-main`，主会话留在宿主，其余会话进沙箱。后端可选 docker（默认）、podman、ssh、openshell、crabbox（租用 Daytona 的云机）（[官方](https://docs.openclaw.ai/gateway/sandboxing)、[官方](https://docs.openclaw.ai/gateway/sandboxing/modes-scope-and-backend)）。
- 容器的范围和保留：
  - scope 默认是 agent，每个 agent 一个容器；也可选 session 或 shared。
  - 容器空闲 15 分钟后停止，下一轮重新启动同一个容器；停止时工作区和容器的可写层保留，tmpfs 和后台进程丢失。
  - 改配置后用 `openclaw sandbox recreate` 重建（[官方](https://docs.openclaw.ai/gateway/sandboxing/docker-backend)、[官方](https://docs.openclaw.ai/gateway/config-agents/sandbox)）。
- 工具和循环：
  - Gateway 和 agent 循环始终在宿主上。
  - exec、读写编辑、apply_patch、process 进沙箱，经 docker CLI 执行；沙箱后端失败时，不会退回宿主执行。
  - workspaceAccess 默认 none，设成 ro 或 rw 才挂载宿主的工作区（[官方](https://docs.openclaw.ai/gateway/sandboxing/workspace-access)）。
- 凭据：模型密钥存在宿主的 ~/.openclaw，不挂进容器；云 worker 模式下，命令只拿到占位符，由出口代理换成真密钥（[官方](https://docs.openclaw.ai/gateway/security/secrets-and-storage)、[官方](https://docs.openclaw.ai/gateway/cloud-workers)）。
- 网络和资源：默认 `network: none`，可以改成 bridge，禁止 host；pidsLimit 默认 1024；cpus、memory 可以配置，官方没给默认值（官方 config-agents/sandbox）。
- 安全：官方说沙箱"不是完美的安全边界"；宿主上的 exec 默认不审批；提示注入"不是已解决的问题"（[官方](https://docs.openclaw.ai/tools/exec-approvals)、[官方](https://docs.openclaw.ai/gateway/security/prompt-injection)）。
- 部署：
  - Linux 上默认装 systemd 用户服务，常驻的主机可以改用系统级服务。
  - VPS 文档用 Compose，端口不对公网开放，经 SSH 隧道访问。
  - Gateway 本身跑在容器里时，要开沙箱就得挂载宿主的 docker.sock（[官方](https://docs.openclaw.ai/platforms/linux)、[官方](https://docs.openclaw.ai/install/docker-vm-runtime)）。
  - Cloudflare 的实验项目 Moltworker 把整个 Gateway 放进 Cloudflare Sandbox 容器（[官方仓库](https://github.com/cloudflare/moltworker)）。

### 5.2 Hermes Agent（v1.0.0，2026-12-08）

- 后端：`terminal.backend` 默认 local，在宿主上以同一用户执行。内置后端还有 docker、ssh、modal、daytona、vercel_sandbox，singularity 等以插件提供。官方的生产建议是用 docker 后端并限制资源（[官方配置](https://hermesagent.com/docs/user-guide/configuration)、[官方安全](https://hermesagent.com/docs/user-guide/security)）。
- 容器的保留：
  - docker 后端默认只有一个持久容器，跨会话、跨子 agent 复用，Hermes 重启后也复用。
  - 设 `container_persistent: false` 后改为每个会话一个容器，空闲 300 秒删除。
  - Modal 在清理时做快照、下次恢复；Daytona 用停止和恢复；快照只保存文件系统，不保存进程（官方配置、[官方 Docker](https://hermesagent.com/docs/user-guide/docker)）。
- 工具和循环：循环在宿主；终端、execute_code 和文件工具都经 docker exec 进同一个容器执行。ssh、modal、daytona 后端在拆除时，把远端的改动同步回宿主（官方配置）。
- 凭据：Hermes 自己的 .env、auth.json 不挂进沙箱；名字含 KEY、TOKEN、SECRET、PASSWORD 的环境变量一律剥掉，要用必须显式透传（官方配置、官方安全）。
- 网络和资源：
  - docker 后端默认能上网；设 `docker_network: false` 等于 `--network=none`，文件工具同样受限。
  - 默认 1 核、5120 MB 内存、50 GB 磁盘（磁盘限额要 XFS 配额才生效），进程数上限 256，去掉全部特权（cap-drop ALL）（官方）。
- 安全：
  - 容器类后端跳过危险命令的审批，理由是"容器本身就是边界"。
  - 需要网络隔离时，把执行放到独立的机器上，用 ssh 后端；网关不要用 root 运行（官方安全）。
- 部署：`hermes gateway install` 装 systemd 用户服务，官方建议配合 enable-linger；也可以加 `--system` 装成系统服务。官方镜像推荐 2 到 4 GB 内存、2 核（[官方](https://hermesagent.com/docs/user-guide/multi-profile-gateways)、官方 Docker）。

### 5.3 Agent Zero（v2.16）

- 整个框架连同工具跑在同一个容器里，README 要求跑在 Docker 或其他隔离环境里（[官方 README](https://github.com/agent0ai/agent-zero)）。
- 只挂载 /a0/usr（设置、聊天、记忆、项目、工作区）；跨大版本必须换新镜像，再做备份和恢复（[官方](https://github.com/agent0ai/agent-zero/blob/main/docs/setup/installation.md)）。
- 密钥存在 usr/secrets.env，模型只看到占位符，输出里的密钥会被遮蔽（[源码](https://github.com/agent0ai/agent-zero/blob/main/helpers/secrets.py)）。推断：命令和密钥文件在同一个容器里，命令能直接读到这些文件。

### 5.4 OpenHands（v1.51.0）

- V0：agent 在容器外，经 REST 调用容器内的 action execution server（[官方，已标为 legacy](https://docs.openhands.dev/usage/architecture/runtime)）。
- V1：agent 循环和工具合并在 agent server 一个进程里，整体放进沙箱（[官方](https://docs.openhands.dev/sdk/arch/agent-server)）；推断 V1 的 Docker 沙箱里有模型密钥。沙箱提供方有 docker（推荐）、process（官方称"unsafe, but fast"）、remote。
- VM 部署指南：单用户 2 vCPU、4 GB 内存够用；端口不开放，经 SSH 隧道或带 TLS 的反向代理访问；原话是"把 VM 当可信基础设施"（[官方](https://docs.openhands.dev/openhands/usage/agent-canvas/backend-setup/vm)）。

### 5.5 Letta（Letta Code 0.34.98）

- 工具跑在 agent harness 所在的机器上，自托管的 App Server "has shell and filesystem access on its host"（[官方](https://docs.letta.com/self-hosting)）。
- Letta Cloud 用托管的云沙箱，或用户自带的机器：那台机器上跑 `letta server`，只建立出站 WebSocket，不用开入站端口（[官方](https://docs.letta.com/platform/computers/byom)）。
- agent 的身份、对话和记忆跟着 agent 走，不存在沙箱里（[官方](https://docs.letta.com/platform/computers)）。
- 模型只看到 `$SECRET_NAME`，执行 shell 时才注入为环境变量，输出里遮蔽（[官方](https://docs.letta.com/configuration/secrets)）。

---

## 6. 沙箱基础设施

### 6.1 海外

| 服务 | 隔离 | 启动 | 持久化 | 自托管 | 价格（美元，每 vCPU·时 / 每 GiB 内存·时） |
|---|---|---|---|---|---|
| E2B | Firecracker | 80 到 150 毫秒 | 暂停时保存文件系统和内存，默认永久保留；快照 | 可以，E2B Embed 单机（需要 KVM） | 0.050 / 0.016 |
| Daytona | 默认容器，另有虚拟机 | 不到 90 毫秒（容器） | 停止保留磁盘，可归档；虚拟机暂停含内存 | 旧版 AGPL 已存档，2026-06 起核心闭源 | 同 E2B，磁盘另收费 |
| Modal | gVisor 或微虚拟机 | 1 秒内 | 默认一次性；持久沙箱（alpha）只存文件系统 | 不能 | 约 0.071 / 0.024 |
| Fly.io Sprites | 微虚拟机 | 温唤醒 0.1 到 0.5 秒，冷唤醒 1 到 2 秒 | 磁盘永久保留，温态保留内存；检查点 | 不能 | 0.0385 / 0.022，只在活跃时收 |
| Cloudflare Sandbox | 微虚拟机 | 常见 1 到 3 秒 | 实例一停磁盘就清空；快照 30 天，可挂 R2 | 不能 | 约 0.072 / 0.009，另需 5 美元/月的套餐 |
| Vercel Sandbox | Firecracker | 亚秒 | 停止时自动给文件系统打快照 | 不能 | 0.128（活跃时）/ 0.021 |
| AWS AgentCore | Runtime 每个会话一台微虚拟机 | 没查到 | 每段最长 8 小时；会话存储（预览） | 不能 | 0.128 / 0.017 |

- E2B（[官方文档](https://docs.e2b.dev/sandbox/persistence)、[密钥](https://docs.e2b.dev/secrets)、[E2B Embed](https://github.com/e2b-dev/runtime/tree/main/embed)）：
  - 默认 5 分钟超时后销毁，可以改成暂停；连续运行上限 Hobby 1 小时、Pro 24 小时，暂停一次就重新计时。
  - 密钥存在 E2B，由出口代理按目标主机注入请求头。
  - E2B Embed 是 Apache-2.0 许可，可以在单机上自托管全套，需要 KVM。
- Daytona：
  - 闲置 15 分钟自动停止，停止后只收磁盘费；环境变量里只放占位符，出口代理在目标是白名单主机时换成真值（[官方](https://www.daytona.io/docs/en/sandboxes)、[官方](https://www.daytona.io/docs/en/secrets)）。
  - 有 OpenClaw 的部署指南（[官方](https://www.daytona.io/docs/en/guides/openclaw)）。
- Modal：出站策略按域名或 CIDR 放行，可以在沙箱外给 HTTPS 请求注入密钥，运行中能改（[官方](https://modal.com/docs/guide/sandbox-networking)）。
- Fly.io Sprites：Connectors 的令牌由网关保管，默认拒绝；出站走 DNS 白名单（[官方](https://docs.fly.io/sprites/concepts/connectors)、[官方](https://docs.fly.io/sprites/concepts/lifecycle)）。
- Cloudflare Sandbox：默认不能出网；Worker 的出站处理器拦截发往指定主机的请求，再加上凭据（[官方](https://developers.cloudflare.com/sandbox/network/)、[官方](https://developers.cloudflare.com/sandbox/concepts/lifetime/)）。Moltworker 估计 4 GiB 的实例全天开着约 34.5 美元/月（[官方博客 2026-01-29](https://blog.cloudflare.com/moltworker-self-hosted-ai-agent/)）。
- Vercel Sandbox：Firecracker；单次会话最长 24 小时，恢复后重新计时；防火墙可以在出口给匹配的请求加凭据头（[官方](https://vercel.com/docs/sandbox/concepts)、[官方](https://vercel.com/docs/sandbox/concepts/firewall)）。
- AWS AgentCore：
  - Runtime 每个会话一台微虚拟机，默认 2 vCPU、8 GB；闲置 15 分钟或运行满 8 小时就回收（[官方](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-sessions.html)）。
  - 北京、宁夏区域有 Runtime V1 和内置工具（[官方](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/agentcore-regions.html)）。
- 公开案例：Manus、Genspark 用 E2B；Perplexity 2024 年用过 E2B，2026-07 称 Computer 已全部迁到自研的 SPACE。其余点名的客户大多是编程 agent。

### 6.2 国内

- **阿里云无影 AgentBay**：
  - 环境和隔离：
    - 官方镜像有 linux、windows、browser、code、mobile 五种（[官方](https://help.aliyun.com/en/agentbay/developer-reference/core-concept)）。
    - 安全白皮书说每个沙箱是带独立内核的虚拟机（[官方](https://help.aliyun.com/zh/agentbay/agentbay-security-white-paper)），产品介绍页却说是"企业级安全容器"（[官方](https://help.aliyun.com/zh/agentbay/product-overview/what-is-eds-agentbay)），两处不一致。
  - 生命周期和保留：
    - 默认空闲 5 分钟释放，最长运行 30 分钟；可以关掉自动释放，或者续期（[官方 SDK 文档](https://github.com/agentbay-ai/wuying-agentbay-sdk/blob/main/docs/guides/common-features/basics/session-management.md)）。
    - Context 存在 OSS 上，会话启动时下载、结束时上传（[官方 SDK 文档](https://github.com/agentbay-ai/wuying-agentbay-sdk/blob/main/docs/guides/common-features/basics/data-persistence.md)）。
  - 网络：沙箱没有公网 IP；域名规则默认全部放行，只有 Windows 支持。提示注入防护明确写明由客户负责（安全白皮书）。
  - 价格：Basic 免费，Pro 999 元/月（[官方](https://help.aliyun.com/zh/agentbay/product-overview/agentbay-billing-instructions)）。
- **阿里云 Agent Sandbox**：
  - 每个沙箱一台独立的虚拟机，兼容 E2B；可以休眠，能从检查点批量克隆；出站有允许和拒绝列表；长期凭据不放进沙箱（[官方](https://www.alibabacloud.com/help/en/agent-sandbox/product-overview/agent-sandbox-overview)、[官方](https://help.aliyun.com/en/agent-sandbox/e2b-compatibility-explanation)）。
  - ACS 版在公测，内地价格 vCPU 0.078 元/时（[官方](https://help.aliyun.com/zh/cs/user-guide/agent-sandbox/)）。
  - 函数计算的 AgentRun 有代码沙箱和浏览器沙箱（微虚拟机）（[官方](https://help.aliyun.com/en/functioncompute/what-is-agentrun)）。
- **腾讯云 Agent Runtime**（[官方产品页](https://cloud.tencent.com/product/ags)、[官方文档](https://cloud.tencent.com/document/product/1814/124823)、[官方价格](https://cloud.tencent.com/document/product/1814/133249)）：
  - 虚拟机级隔离，有代码、浏览器、手机、Computer Use 几类环境。
  - 底层是开源的 CubeSandbox：基于 KVM 的微虚拟机，支持快照、克隆、回滚；CubeEgress 在请求出站时注入凭据，可以按域名过滤（[官方仓库](https://github.com/TencentCloud/CubeSandbox)）。
  - 暂停时可以连内存一起保留，暂停期间不收 CPU 和内存费用。
  - 产品页称元宝、MiniMax 在用。
- **火山引擎 AgentKit 沙箱**：兼容 E2B，可以暂停、做快照，能托管凭据（[官方 2026-09-24](https://docs.volcengine.com/docs/agentkit/Product_features?lang=zh)）。

---

## 7. pi-durable 和 pi-env 的执行环境（本地核实）

- pi-durable 1.5.0：
  - `env` 是宿主提供的工厂函数，每次工具调用、准备请求时调用，参数是对话编号、agent 的 cwd 和已提交数据的读取器（`EnvTarget`）。README 原话："one function serves a directory per conversation or a container per conversation"。自定义执行环境要设 `id`，同一个 id 看到同样的文件（`pi/packages/durable/README.md` 的 Environment 一节、`src/harness/types.ts`）。
  - 系统提示片段的参数里有本次请求的执行环境（`PromptInput.env`，`src/harness/types.ts`）。
  - `NodeExecutionEnv` 把相对路径解析到 cwd，但不限制绝对路径，也不隔离进程（[pi-durable.md](./pi-durable.md) 6.4 节）。示例 28 每个对话一个执行环境（`test/examples/28-sandbox-per-conversation.ts`）。
- pi-env 1.5.0（2026-12-09 下载 npm 包查看，没有装进项目）：
  - 包的说明是"Remote execution environments for Pi Durable: a small daemon deployed over SSH and its ExecutionEnv client"。依赖 pi-durable 1.5.0、chord 1.5.0（精确版本），MIT 许可，源码在 earendil-works/pi 仓库的 packages/env；本机的 pi 克隆是稀疏检出，没有这个包。
  - 由一个 Rust 写的守护进程和 `RemoteExecutionEnv` 组成：守护进程在它所在的机器上执行文件操作和命令，经标准输入输出上的分帧协议通信（`docs/protocol.md`）。README 称结果和 `NodeExecutionEnv` 在那台机器上运行时一致，只有错误信息可能不同；包里用 pi-durable 的执行环境一致性测试，以及和 `NodeExecutionEnv` 的对比测试检查（`docs/semantics.md`）。
  - `Connection` 的 `command` 是启动守护进程的命令，后面自动加上 `serve --token <hex>`。第一次请求时才启动，断了以后下一次请求再启动。守护进程启动后先输出 `PI-ENV <token>` 一行，这之前的输出（比如 shell 的启动信息）丢掉（`dist/connection.js`、`docs/protocol.md`）。
  - SSH：`connectSsh`、`sshConnection` 检测远端系统，部署包里对应的守护进程（按 SHA-256 命名，每次启动前校验）；ssh 用 BatchMode，按应用自己的 known_hosts 严格校验主机密钥，不转发任何东西（README）。
  - `LocalExecutionEnv` 是 `NodeExecutionEnv` 加上经本机守护进程的 `listFiles`；`localDaemon()` 是本机用的守护进程（README）。
  - 支持 Linux、macOS、Android（Termux）、Windows 的 x86-64 和 arm64；Windows 上字符串命令经 Git Bash 执行。包里带 8 个平台的守护进程，每个约 2 到 2.6 MB。
  - 1.5.0 的更新日志：Unix 上 `Connection.close()` 不再留下运行中的命令，守护进程收到 SIGTERM、SIGINT、SIGHUP 时，先结束它起的进程组再退出。

---

## 8. 与 TGA 相关的待讨论问题

背景（TGA 现状）：

- 工具以运行后端的 tga 账户执行，没有隔离（SPEC 第 8 节"工具的权限"）。服务器是阿里云的 Ubuntu 24.04，2 vCPU、4 GiB，在中国内地（DECISIONS 2026-12-09"上云（B-1）"）。
- 阿里云的元数据服务地址是 100.100.100.200；加固模式的访问凭证只能在实例内部生成，防的是 SSRF（[阿里云](https://help.aliyun.com/zh/ecs/user-guide/view-instance-metadata/)、[仅加固模式](https://help.aliyun.com/zh/ecs/user-guide/access-instance-metadata-using-hardened-only-mode)）。
- 已定的方向："以后给 worker 配云电脑时，只替换执行环境，agent 循环仍留在同一个进程"（DECISIONS 2026-12-05"云端架构与传输"）。

问题：

1. 执行环境放在哪：
   - 同一台服务器上的进程级沙箱（bubblewrap）；
   - 同一台服务器上的长期容器（Docker、Podman、systemd-nspawn）；
   - 另一台云服务器（pi-env 经 SSH）；
   - 托管的沙箱服务（阿里云 Agent Sandbox、腾讯 Agent Runtime 等）。

   相关事实：商业平台是虚拟机级（1.2 节第 5 条）；单用户自托管的 OpenClaw、Hermes 用容器（第 5 节）；自托管微虚拟机（E2B Embed、CubeSandbox）要 KVM，阿里云的文档只说弹性裸金属支持嵌套虚拟化（第 2 节）。
2. 一个长期的执行环境给所有对话共用（Grok Bot 一个账户一台、Hermes 一个持久容器），还是每个对话一个（Managed Agents、Claude Code 网页版每个会话一台；OpenClaw 可以按 session）？
3. 读、写、编辑是否和 bash 一起放进执行环境？Claude Code 本地只沙箱 shell，读写工具在外；OpenClaw、Hermes、Managed Agents、Muse 的文件工具和命令走同一个执行环境；pi-env 的守护进程能承担全部四个工具（第 7 节）。
4. agent 在执行环境里有多大权限，能不能装系统软件、有没有 root？dots 实测没有 sudo（二手）；Muse 容器里的 root 只对应宿主上的普通用户；Codex 现行版可以 SSH 进虚拟机；Manus Cloud Computer 保留装过的工具。
5. 保留什么、怎么重建：
   - 工作区、装过的软件、后台进程各保不保留？
   - 装的软件烘进镜像（OpenClaw、Hermes），还是随快照保留（dots、Manus Cloud Computer）？
   - 重建是从镜像重来、工作区挂在外面（OpenClaw、Hermes），还是快照回滚（Perplexity、dots）？
   - 工作区多久做一次快照或备份？现在服务器每周备份一次（SPEC 9.2）。
6. 密钥：模型的密钥只有后端用，不需要进执行环境。以后 bash 需要的凭据（比如 GitHub 令牌）怎么给：占位符加出口代理注入（多数平台的做法），还是不给？
7. 网络：
   - 执行环境默认能不能上网？面向消费者的多半放开，面向开发者的多半收紧。
   - 是否挡住阿里云的元数据服务和内网网段？
   - 以后要不要域名白名单？
8. 资源：执行环境的 CPU、内存、进程数上限设多少（Hermes 默认 1 核、5120 MB、256 个进程；OpenClaw 默认 1024 个进程）？和后端在同一台机器上时，怎么不拖垮后端？
9. 网页全文文件放在哪（STATUS 等待决定第 5 条）：执行环境换了以后，模型只读得到执行环境里的文件。
10. 开发者能不能看到、接管 agent 的电脑？以后是否让 agent 用开发者自己的电脑？dots、Grok Bot、Manus 等都有这个功能，默认不连或者每次都问；pi-env 支持 Windows 和 macOS 远端。
11. 本机 Windows 上开发时怎么办：不隔离、用 WSL2，还是连一个开发用的执行环境？Claude Code 的沙箱不支持原生 Windows（4.2 节）。
12. 执行环境起不来时：拒绝执行工具（OpenClaw 不会退回宿主执行），还是退回不隔离（Claude Code 默认警告后不隔离执行，可以设成失败）？

---

## 9. 出处

- 各节正文里的链接就是出处，标了"官方"或"二手"，有日期的写了日期。
- 本地资料：
  - pi-durable 1.5.0：`pi/packages/durable/README.md`（Environment 一节）、`src/harness/types.ts`、`src/env/index.ts`、`src/env/node.ts`、`test/examples/28-sandbox-per-conversation.ts`；[pi-durable.md](./pi-durable.md)。
  - pi-env 1.5.0 的 npm 包：`README.md`、`docs/protocol.md`、`docs/semantics.md`、`CHANGELOG.md`、`package.json`、`dist/*.d.ts`、`dist/connection.js`。
  - WSL2 的 Ubuntu-24.04：`/etc/apparmor.d` 里的配置文件；apparmor-profiles 4.0.1 软件包里的 `usr/share/apparmor/extra-profiles/bwrap-userns-restrict`。
- 相关的旧调研：[cloud-architecture.md](./cloud-architecture.md) 2.3 节（dots）、[claude-projects-always-on.md](./claude-projects-always-on.md)、[agent-harness-survey.md](./agent-harness-survey.md)。
