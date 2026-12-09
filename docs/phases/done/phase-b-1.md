# 阶段 B-1：上云

状态：已完成（2026-12-09），已归档。本文只作历史记录，不作为开发依据：当前行为以 [SPEC.md](../../SPEC.md) 为准，代码怎么组织以 [ARCHITECTURE.md](../../ARCHITECTURE.md) 为准。

## 1. 目标

做完后：

- 后端在阿里云的 Ubuntu 24.04 服务器上由 systemd 常驻，以专门的 tga 账户运行，开机自启，出错退出后自动重启；
- 开发者在 Windows 上经 SSH 隧道用 `tga cli` 连上去，阶段 A 的功能照常能用；换一份配置（`--config`）就能连本机的后端试新代码；
- 每周一份加密备份传到 GitHub 私有仓库的 Release，旧的不删，实际恢复过一次；
- 测试在 Linux（WSL2 和 GitHub Actions）上全部通过，阶段 A 全仓审阅里要在 Linux 上核实的几项有了结论。

## 2. 范围

| 包含 | 不包含（去向） |
|---|---|
| 服务器的安装：账户、目录、Node 24、代码、systemd、时区、安全检查 | 执行环境隔离、systemd 的加固选项（B-2） |
| SSH 隧道；CLI 去掉自动复制令牌、新增 `--config`、改提示 | 域名、证书和 `wss://`（以后有不会 SSH 的用户、桌面版或手机时再定） |
| 备份：age 加密、GitHub Release、systemd 定时器、恢复步骤和一次实际恢复 | 首次连接的简化，比如像 `gh auth login` 那样的登录流程（以后再做） |
| WSL2 和 GitHub Actions 上跑全部测试，修 Linux 上才出现的问题 | 在 CLI 里查看和修改 TGA.md、models.json（以后桌面版提供界面） |
| 顺带：全仓审阅第 9、10、11 项的核实；第 12 项的"显示原因"、第 20、26、28 项；A-2 审查第 2 条 | 协议版本协商：CLI 和后端仍要出自同一个提交 |
| 部署说明 `deploy/README.md` | 备份失败的提醒（B-7 做任务状态时再考虑） |
| | 服务器访问境外网站的网络配置（开发者自己维护，不进仓库） |
| | 第 12 项"中间设备回的 401/403 被当成令牌被拒"那一半：走 SSH 隧道，中间没有会回 HTTP 状态的设备 |
| | 第 9 项属实时的修复（随 B-2 的隔离解决） |
| | 第 15 项的代码修改：只在规格里写明恢复备份以后重开 CLI |

## 3. 依据

- DECISIONS.md：
  - 2026-12-03"分阶段实现"：接入 Router 之前要上云。
  - 2026-12-05"云端架构与传输"：普通云服务器、Ubuntu Server LTS、systemd 守护；访问令牌认证；后端只监听本机。
  - 2026-12-05"开发语言、工具链和包名"：本地和云端都用 Node 24，依赖写精确版本。
  - 2026-12-05"阶段 A 的运行平台……"：上云前在 Linux 上把测试完整跑一遍。
  - 2026-12-07"本地工具（A-4）"：时间按后端所在系统的时区，启动时读一次。
  - 2026-12-08"阶段 A 全仓审阅的处理"：要在 Linux 上确认的推测并进上云前的完整验证。
  - 2026-12-09"阶段 B 的拆分和顺序"：B-1 以后、B-2 以前，服务器上的工具不隔离，接受这期间的风险。
  - 2026-12-09"上云（B-1）"：这一阶段讨论定下的决定。
  - 2026-12-09"备份改为每周一次，旧备份不删"：第 5 步开始前改定的备份周期和保留。
  - 2026-12-09"备份用 age 的传统密钥（X25519），不用抗量子密钥"：第 5 步安装时定下。
- 2026-12-09 查到和实测的事实：
  - Claude、GPT、Gemini 的 API 都不支持中国内地、香港和澳门（[Anthropic](https://www.anthropic.com/supported-countries)、[OpenAI](https://help.openai.com/en/articles/5347006-openai-api-supported-countries-and-territories)、[Google](https://aistudio.google.com/docs/available-regions.md.txt) 的支持地区列表）。
  - 域名解析到阿里云内地服务器、备案没接入阿里云时，访问会被阻断（[阿里云备案说明](https://help.aliyun.com/document_detail/36922.html)）。
  - 服务器直连时：Exa、GitHub、npm、nodejs.org 连得上；Jina 和维基百科超时；Google、Reddit 在 TLS 握手时被断开。开发者在服务器上配好系统层面的网络以后，这些都能访问。
  - 服务器重置成了阿里云的 Ubuntu 24.04 公共镜像（[阿里云 Ubuntu 镜像](https://help.aliyun.com/zh/ecs/ubuntu-image)）。Ubuntu 24.04 自带的是 Node 18（[Ubuntu 软件包](https://packages.ubuntu.com/source/noble/nodejs)），Node 24 从 NodeSource 的 `node_24.x` 源装（[nodesource/distributions](https://github.com/nodesource/distributions)）。
  - 阿里云导入密钥对只支持 RSA、DSA、ECDSA，不支持 ed25519（[ImportKeyPair](https://help.aliyun.com/zh/ecs/api-importkeypair)）。
  - pi-durable 的 tga.db 由 chord 打开：WAL 模式、`synchronous = NORMAL`，不加排他锁（`chord/dist/sqlite/node.js`），别的进程可以同时读。`VACUUM INTO` 在一个读事务里生成一份前后一致的副本（[SQLite](https://www.sqlite.org/lang_vacuum.html#vacuuminto)）；运行中直接复制文件可能得到坏的副本（[SQLite](https://www.sqlite.org/howtocorrupt.html)）。
  - pi-durable 在 Linux 上用 `/bin/bash`，不看账户的登录 shell（`pi-durable/dist/env/node.js`），所以 tga 账户的登录 shell 可以设成 nologin。
  - GitHub：Git 不是用来做备份的（[About large files on GitHub](https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github)）；Release 的单个附件小于 2 GiB，总大小和流量不限（[About releases](https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases)）。
  - 英国 ICO：备份里的数据没法马上删掉时，要让它不再被使用（beyond use），并告诉用户会怎样（[Right to erasure](https://ico.org.uk/for-organisations/guide-to-dp/guide-to-the-uk-gdpr/individual-rights/right-to-erasure)）。
- 成熟产品的做法：
  - [OpenClaw](https://unpkg.com/openclaw@2026.11.13/docs/gateway/remote.md)：后端默认只监听本机；远程连接用 Tailscale Serve 或 SSH 隧道，"SSH tunnel is the fallback that works from any machine"；不只监听本机时必须设令牌；连公网地址必须用 `wss://`。[Linux 文档](https://docs.openclaw.ai/platforms/linux)：默认装成用户级 systemd 服务，一直开着的服务器用系统服务。
  - Docker 客户端可以经 SSH 连远程的 Docker 服务（[Docker 文档](https://docs.docker.com/engine/security/protect-access/)）；kubectl 的 `--kubeconfig`、docker 的 `--config` 用来换配置文件。
  - pi 仓库的 CI 在 `ubuntu-latest` 上 `npm ci` 再跑检查（pi 仓库 `.github/workflows/ci.yml`）。
  - 开发环境和正式环境分开，同时尽量一致（[The Twelve-Factor App 第十条](https://12factor.net/dev-prod-parity)）。
- 阶段 A 全仓审阅（[reviews/2026-12-08-phase-a.md](../../reviews/2026-12-08-phase-a.md)）第 9、10、11、12、15、20、26、28 项，A-2 整体审查（[reviews/2026-12-06-a-2.md](../../reviews/2026-12-06-a-2.md)）第 2 条。

## 4. 改动的文件

| 文件 | 改动 |
|---|---|
| `src/cli/cli.ts` | `--config`；帮助文字；退出前等 config.json 写完 |
| `src/cli/config.ts` | 不再自动复制令牌；没有令牌时报错；写回时先读当前文件、只换当前对话、原子写入并排队 |
| `src/cli/connection.ts` | 令牌被拒的提示；连不上时显示原因 |
| `src/shared/atomic-write.ts`（从 `src/server/` 挪来） | `writeAtomically()`、`removeLeftoverTemps()`，后端和 CLI 共用 |
| `src/server/model-config.ts`、`tga-md.ts`、`serve.ts` | 改从 `shared/` 引入 |
| `src/server/web/web-search.ts` | 整个连接过程设超时（第 20 项） |
| `src/server/gateway.ts` | 关闭时断开只发了半截请求的 HTTP 连接（第 26 项） |
| `src/server/serve.ts` | 后台报告的日志补字段（第 28 项） |
| `deploy/tga.service`（新） | 后端的 systemd 服务 |
| `deploy/backup.sh`、`deploy/tga-backup.service`、`deploy/tga-backup.timer`（新） | 备份 |
| `deploy/README.md`（新） | 部署说明：安装、更新、隧道和 CLI 配置、备份、恢复、改 TGA.md 和 models.json |
| `.github/workflows/ci.yml`（新） | GitHub Actions |
| `test/` | 相应的测试；测自动复制令牌的用例删掉或改写（开发者已同意） |

## 5. 服务器

### 5.1 布局

| 项 | 做法 |
|---|---|
| 系统 | Ubuntu 24.04 LTS，阿里云公共镜像，不装管理面板 |
| 登录 | 开发者用 SSH 密钥登录（现在直接用 root），密码登录关闭 |
| 运行账户 | `tga`：系统账户，没有密码，登录 shell 是 `/usr/sbin/nologin`，不在 sudo 组 |
| 代码 | `/opt/tgagent`，归 root（用 sudo 安装和更新），tga 只能读；`npm ci --omit=dev` 装运行要的依赖 |
| 数据 | tga 的默认数据目录 `/home/tga/.tgagent/server/`（0o700），不用 `--data` |
| 端口 | 后端只监听 127.0.0.1:7420；安全组入方向只开 22 |

为什么分两个账户：模型的读、写、编辑、bash 都以运行后端的账户执行（SPEC 3.10）。用登录账户（root 或能 sudo 的账户）运行的话，模型就有了 root 权限，也能改 TGA 自己的代码；用 tga 运行，这两件都做不到。B-2 做隔离时也接着用这个账户。

### 5.2 安装

一次性的步骤，写进 `deploy/README.md`，命令都在服务器上执行，统一加 `sudo`（用 root 登录时也照样能用）：

1. 时区：`sudo timedatectl set-timezone <开发者所在的时区>`。
2. 软件：`git`、`sqlite3`、`age`（Ubuntu 软件源）；`gh`（GitHub 官方的 apt 源）；Node 24（NodeSource 的 `node_24.x` 源）。装完 `node -v` 确认是 24。
3. 账户：`sudo adduser --system --group --home /home/tga --shell /usr/sbin/nologin tga`。
4. 代码：`sudo git clone` 仓库到 `/opt/tgagent`（归 root），再 `sudo npm ci --omit=dev`。
5. models.json：里面有密钥，由开发者自己从本机复制：`scp` 到登录账户的家目录，`sudo install -d -o tga -g tga -m 700` 建好 `/home/tga/.tgagent` 和 `server/`，`sudo install -o tga -g tga -m 600` 放进去，再删掉家目录里那份。服务器上的 tga.db、TGA.md、工作文件夹从空的开始，本机的数据不搬。
6. 服务：把 `deploy/tga.service` 复制到 `/etc/systemd/system/`，`sudo systemctl daemon-reload`，`sudo systemctl enable --now tga`；`journalctl -u tga` 里看到"已启动"。

不涉及密钥的命令，经开发者同意后由我经 SSH 执行；models.json、备份用的 GitHub 令牌和 age 私钥，由开发者自己处理。

### 5.3 systemd 服务

`deploy/tga.service`：

```ini
[Unit]
Description=TGA 后端
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=tga
Group=tga
WorkingDirectory=/opt/tgagent
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning /opt/tgagent/src/main.ts serve
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

- systemd 为 `User=` 的服务设好 `HOME`，所以默认数据目录就是 `/home/tga/.tgagent/server`。
- `systemctl stop` 发 SIGTERM，后端照 SPEC 3.8 正常关闭，退出码 0，不重启。
- 存储出错（SPEC 3.8）、被强行结束时退出码不是 0，5 秒后重启，pi-durable 从已提交的状态接着做。
- 启动失败（比如 models.json 写坏了）也会每 5 秒重启一次，日志里一直是同一条错误，改好就自动起来。
- 不加 `ProtectSystem` 之类的加固选项，B-2 和隔离一起定。

### 5.4 更新

1. 开发者同意推送以后，我把提交推到 GitHub。
2. 服务器上：`cd /opt/tgagent && git pull --ff-only && npm ci --omit=dev && sudo systemctl restart tga`。
3. 开发者电脑上的代码也到同一个提交：协议不做版本协商（SPEC 第 8 节）。本机改了协议、还没部署时，用本机的 CLI 连云端可能出错，先部署或先切回部署的提交。

重启会打断正在进行的回答：已生成的部分保留为一条被中断的回答，重启后重新发送这次请求，回答重新生成，内容可能和中断前不同（SPEC 第 7 节"后端重启或崩溃"）。先不写部署脚本。

### 5.5 时区、网络和日志

- 时区：后端启动时读一次系统时区（DECISIONS 2026-12-07）。改了时区要重启服务。
- 网络：服务器访问境外网站的网络，由开发者用系统层面的方式自己配置，不进仓库。TGA 不读代理设置（SPEC 第 8 节），systemd 服务也不继承登录时的环境变量，所以只对系统层面的配置生效。国内模型的接口直连。
- 日志：后端的输出进 journald，用 `journalctl -u tga` 看。日志本来就不带令牌、密钥和对话内容（SPEC 3.9）。

### 5.6 安全检查

部署后逐项检查，结果记进收尾的提交说明：

| 检查 | 命令或做法 | 应该看到 |
|---|---|---|
| 密码登录已关 | `sudo sshd -T \| grep -i passwordauthentication` | `passwordauthentication no` |
| 只开 22 | 阿里云控制台的安全组 | 入方向只有 22 |
| 后端只听本机 | `ss -ltnp \| grep 7420` | `127.0.0.1:7420` |
| 数据目录的权限 | `sudo stat -c '%a %U' /home/tga/.tgagent/server /home/tga/.tgagent/server/models.json` | `700 tga`、`600 tga` |
| 没有 RAM 角色 | 控制台的实例详情 | 没有绑定。模型的 bash 访问得到元数据服务，绑了角色就能取到它的临时密钥 |
| 服务的环境变量里没有密钥 | `sudo cat /proc/<进程号>/environ \| tr '\0' '\n'` | 只有 systemd 设的那几个（第 11 项） |

## 6. 连接

### 6.1 SSH 隧道

- 开发者电脑上：`ssh -N -o ExitOnForwardFailure=yes -L 17420:127.0.0.1:7420 tga`，窗口一直开着。`tga` 是 `~/.ssh/config` 里的简称，已经配了 `ServerAliveInterval 30`、`ServerAliveCountMax 3`，断掉的连接 90 秒内会被发现，ssh 退出。
- 本机这一端用 17420，不用 7420：本机开发用的后端占着 7420。
- 隧道断了，重新运行这条命令；CLI 照常重连（SPEC 6.3），连不上期间状态栏显示原因（7.4）。
- 加密和确认服务器的身份都由 SSH 负责；令牌照常检查。后端和协议不变。

### 6.2 两份 CLI 配置

| | 云端（平时用） | 本机（试新代码） |
|---|---|---|
| 后端 | 服务器上的 systemd 服务 | 开发者电脑上运行 `tga serve` |
| 打开 CLI | 先开隧道，再 `tga cli` | `tga cli --config <本机配置>` |
| 配置文件 | 默认的 `~/.tgagent/cli/config.json` | 比如 `~/.tgagent/cli/local.json` |
| `server` | `ws://127.0.0.1:17420` | `ws://127.0.0.1:7420` |
| `token` | `ssh tga "sudo cat /home/tga/.tgagent/server/token"` 的输出 | 本机 `~/.tgagent/server/token` 的内容 |

每份配置各自记着当前对话，两个 CLI 可以同时开着。

## 7. CLI 的改动

### 7.1 `--config`

- `tga cli [--config <文件>]`：用这个文件代替默认的 `~/.tgagent/cli/config.json`。相对路径按当前目录转成绝对路径。帮助文字写明这个选项，以及令牌要自己填。
- 文件不存在时，和现在一样用默认值新建（`server` 是 `ws://127.0.0.1:7420`，`currentConversation` 是 1，没有 `token`），上层目录一起建，然后按 7.2 报"没有 token"。
- 报错、提示里的路径都是实际用的那个文件。配置写错时，报错的第一行从"config.json 有问题：<路径>"改成"配置文件有问题：<路径>"：用 `--config` 时文件不一定叫 config.json。

### 7.2 不再自动复制令牌

- 去掉"没有 token 时从本机后端的令牌文件复制"。走隧道时地址也是 127.0.0.1，CLI 分不清连的是本机还是云端，会复制错令牌。
- 配置里没有 `token` 时，打印说明，退出码 1：

  ```
  <配置文件的路径> 里没有 token。
  把后端数据目录里 token 文件的内容填进去，再打开 tga cli：本机的后端在 ~/.tgagent/server/token，服务器上的见 deploy/README.md。
  ```

- config.json 写错时附上的正确写法（`FORMAT_HELP`）改掉"token 可以省略……"那一句，改成"token 是后端数据目录里 token 文件的内容"。

### 7.3 令牌被拒

提示改成：`令牌被拒绝：把配置文件里的 token 换成后端数据目录里 token 文件的内容，再重新打开 tga cli`。原来的"删掉 token、重新打开"在去掉自动复制以后不成立了。被拒以后的其他行为不变（SPEC 6.3、6.4）。

### 7.4 连不上时显示原因（第 12 项的一半）

- 一次连接没连上，或者连上以后断了，在状态栏的失败原因那一行显示 `连不上后端（<地址>）：<原因>`。状态仍是"连接中"或"重连中"，照常按间隔重试；订阅成功时清除。这次没有记下原因时（比如后端正常关闭了连接），沿用上一次的。
- 这个原因单独放在连接状态的 `connectFailure` 里，不放进操作失败共用的 `error`：断线时留下的操作提示（比如"不确定是否已经新建，用 /list 看看"）要留在状态栏，不能被每次重试的原因盖掉。失败原因那一行依次取：`error`、没连上时的 `connectFailure`、正在等待重试的模型请求、`runFailure`；连上以后不显示 `connectFailure`。
- 原因：
  - 网络错误按错误代号：`ECONNREFUSED` 写"连接被拒绝"，`ECONNRESET` 写"连接被断开"，`ETIMEDOUT` 写"连接超时"，`ENOTFOUND`、`EAI_AGAIN` 写"找不到这个主机"，其他的直接写代号；
  - 握手收到 401、403 以外的 HTTP 状态：`后端回了 HTTP <状态码>`；
  - 心跳超时（包括握手卡住）：`超过 45 秒没有收到后端的消息`。
- 隧道没开时看到"连接被拒绝"；隧道开着、后端没起来时，ssh 接受了连接又马上断开，看到"连接被断开"。
- 401、403 仍按令牌被拒处理：走 SSH 隧道，中间没有会回 HTTP 状态的设备。

### 7.5 写回 config.json（A-2 审查第 2 条）

- 当前对话变了时：重新读一次配置文件，只换掉 `currentConversation`，其他字段用文件里现在的；再用 `writeAtomically()` 写到同一目录的临时文件、改名替换。
- 文件读不出、写错了或者不见了：不写，状态栏提示"没能记下当前对话：<路径> 有问题"（或"找不到"）。
- 几次写回排队，一个写完再写下一个，最后留下的是最新的当前对话。
- 退出时先等正在写的那次写完，再结束进程。
- 写入经过临时文件，所以写完的文件都是 0o600（原来已有的文件重写时不改权限）。新建默认配置也用 `writeAtomically()`。
- `writeAtomically()` 和 `removeLeftoverTemps()` 从 `src/server/atomic-write.ts` 挪到 `src/shared/atomic-write.ts`，行为不变。`shared/` 只用 Node 自带的模块，`server/` 和 `cli/` 都可以引入它；依赖方向写进 ARCHITECTURE。

## 8. 后端的改动

### 8.1 Exa 的连接超时（第 20 项）

- 连接 Exa 的整个过程（initialize 和之后的那条通知）最多等 30 秒，和单个请求的超时一样。到时关闭这个客户端，等着这次连接的搜索都按超时出错，出错说明和现在的请求超时一样；不重试，下一次搜索重新连接。
- 中止仍然只结束这一次等待，不打断连接（SPEC 3.12）。

### 8.2 关闭时断开半截的 HTTP 连接（第 26 项）

`closeConnections()` 在 WebSocket 连接都关完（或到了 5 秒的期限）以后、等 HTTP 服务关闭之前，调用 Node 自带的 `server.closeAllConnections()`。只发了半截 HTTP 请求的连接立即断开，关闭不再等 Node 的请求头超时（60 秒）。端口只对本机开放，碰到的机会很小；改了以后 `systemctl restart` 也不会被拖住。

### 8.3 后台报告的日志（第 28 项）

`reportLine()` 写出报告里有的全部字段：

- 任务：编号、种类、所在的对话；
- 只有对话没有任务时（比如扩展出错）：对话编号；
- 扩展名、原因（`reason`）、重启次数（`restarts`）、出错的宿主回调（`callback`）。

例：`后台报告 task_interrupted（任务 52：generation，对话 41；原因 restart_limit，重启 5 次）：……`。仍然不写对话内容。

## 9. 备份

### 9.1 备份什么

数据目录里的 tga.db（用 `VACUUM INTO` 生成的副本）、models.json、TGA.md、令牌和整个 `workspace/`。不备份 `tga.db-wal`、`tga.db-shm`、单实例锁 `server.lock` 和它的 `server.lock-journal`（锁是这个 SQLite 文件上的排他事务；第一版漏了日志，恢复演练时发现）、`*.tmp`。压缩包里的顶层是 `server/`，恢复时解到 `/home/tga/.tgagent/` 下面。

### 9.2 怎么备份

`deploy/tga-backup.timer` 每周一服务器时间 0 点（`OnCalendar=weekly`）触发一次 `deploy/tga-backup.service`（`Type=oneshot`，以 root 运行 `deploy/backup.sh`）。定时器设 `Persistent=true`：服务器关机错过了，开机后补跑。手动备份一次：`sudo systemctl start tga-backup`。

`backup.sh` 的步骤：

1. 从 `/etc/tga/backup.env`（root，0o600）读 `BACKUP_REPO`（私有仓库）、`GH_TOKEN`、`AGE_RECIPIENT`（age 公钥）。缺了就失败。这个文件和私有仓库的名字不进公开仓库。
2. 以 tga 身份（`runuser -u tga`）建一个临时目录，用 `sqlite3` 执行 `VACUUM INTO` 把 tga.db 的副本写进去。用 tga 身份是因为 root 打开 WAL 模式的库时，可能建出归 root 的 `-wal`、`-shm`，之后后端就打不开了。
3. 用 GNU tar 打包数据目录（排除 9.1 那几个文件），加上这份副本；直接经管道交给 `age -r` 加密，磁盘上不留没加密的压缩包。打包时文件正好被改动（tar 退出码 1）不算失败。
4. `gh release create` 在私有仓库建一个 Release，标签是 `backup-<UTC 时间>`，附件是加密后的文件。
5. 删掉临时文件。旧的 Release 不删（9.5）。任何一步失败，退出码不是 0，`systemctl status tga-backup` 显示失败，原因在 `journalctl -u tga-backup`。

脚本用 `set -euo pipefail`，不打印令牌。失败时不提醒：开发者偶尔看一眼私有仓库 Releases 页面上最新一个的日期，B-7 做任务状态时再考虑在 CLI 上显示。

### 9.3 密钥和令牌

- age：开发者在自己电脑上用 `age-keygen -pq=false` 生成一对传统的 X25519 密钥：age 1.4.0 起默认生成抗量子密钥，服务器上 Ubuntu 24.04 的 age 1.1.1 不认（DECISIONS 2026-12-09"备份用 age 的传统密钥"）。公钥写进服务器的 `backup.env`；私钥只在开发者电脑上，另外在密码管理器里存一份。私钥丢了，备份就解不开了。
- GitHub：开发者建一个私有仓库，再建一个 fine-grained 令牌，只能访问这个仓库，权限是 Contents 读写（建 Release 要用）。令牌写进 `backup.env`，只有 root 读得到，模型用的 tga 账户读不到。令牌有到期时间，到期前要换新的，否则备份会失败。

### 9.4 怎么恢复

写进 `deploy/README.md`：

1. 开发者电脑上：在私有仓库的 Releases 页面下载附件，`age -d -i <私钥文件>` 解密，`scp` 传到服务器。
2. 服务器上：`sudo systemctl stop tga`；把现在的 `server/` 改名留着；把压缩包解到 `/home/tga/.tgagent/`；`chown -R tga:tga`，数据目录 0o700；`sudo systemctl start tga`。
3. 重开 CLI：开着的 CLI 会继续显示恢复前的内容，新条目显示不出来（第 15 项），写进规格。
4. 确认没问题以后，删掉改名留着的旧目录和传上去的压缩包。

### 9.5 保留和删除

- 每周一份，旧的全部留着，脚本不删（DECISIONS 2026-12-09"备份改为每周一次，旧备份不删"）。要删只能开发者自己在 GitHub 上删。
- 删除会话（以及 B-4 以后删除其他数据）的逻辑不管备份：删掉的数据仍留在已有的备份里。附件是加密的，私钥只在开发者手里。这几点写进规格。

## 10. Linux 上的测试

### 10.1 WSL2

- 开发者装好 WSL2 和 Ubuntu（和服务器一样用 24.04，装在 F 盘）。我经开发者同意，在里面装 Node 24（NodeSource），代码放在 WSL 自己的目录里，不和 Windows 共用 node_modules（biome 这类包按平台装不同的文件）。
- 每一轮：`rsync -a --delete` 把仓库的工作区同步过去（排除 `node_modules`、`.git`、`pi`），依赖变了就 `npm ci`，再分别运行 `npm run check`、`npm run lint`、`npm test`，按退出码判断。`.gitattributes` 让工作区本来就是 LF。
- Linux 上才出现的失败，查清原因再修，每个问题一个提交；修不了或者属于以后阶段的，登记到 STATUS。

### 10.2 GitHub Actions

- `.github/workflows/ci.yml`：推送到 main 和拉取请求时运行；`ubuntu-24.04`，和服务器一样；Node 24；`npm ci`，然后依次 `npm run check`、`npm run lint`、`npm test`。
- 用到的 action 按完整的提交哈希固定版本，后面注明版本号，和"依赖写精确版本"一致。
- 不用任何密钥。推送仍然每次先经开发者同意；结果用 `gh run view --log-failed` 看。
- Windows 上生成的 package-lock.json 已经带着 Linux 版 biome 等可选依赖的条目；`npm ci` 在 Linux 上缺包的话，查清再定怎么改。

### 10.3 要在 Linux 上核实的几项

| 项 | 怎么核实 | 属实时 |
|---|---|---|
| 第 9 项：模型读写一下 server.lock，单实例锁就失效 | WSL2 里写临时脚本：启动后端，在同一个进程里打开再关闭一次 server.lock（读工具就是这样），再在同一个数据目录启动第二个后端，看它能不能起来 | 不修，写进规格的已接受风险：要再启动一个后端才会出事；B-2 隔离以后工具碰不到数据目录，登记到 STATUS 的 B-2 |
| 第 10 项：网速慢时，大的初始视图让心跳超时 | 量本机 tga.db 里各对话初始视图的大小，按窗口 50 条和单条上限估最大值；测隧道的速度（经 SSH 从服务器读一段固定大小的数据计时） | 算下来最大的视图在 45 秒内传不完时再定修法；传得完就把数字写进规格 |
| 第 11 项：能从 /proc 读到后端的环境变量 | WSL2 里确认读得到；服务器上看服务的环境变量（5.6） | 没有密钥就不修，写进规格；B-2 隔离时彻底解决 |

## 11. 边界与已接受的风险

| 项 | 说明 |
|---|---|
| 不隔离 | B-2 以前，模型的工具以 tga 身份执行，能读、改、删数据目录里的一切（tga.db、models.json 的密钥、令牌），能访问阿里云的元数据服务（DECISIONS 2026-12-09） |
| 服务器在内地 | Claude、GPT、Gemini 的 API 用不了；境外网站靠开发者配的网络，网络出问题时 Exa、Jina、部分网站和备份上传都会失败，国内模型不受影响 |
| 账号或实例出问题 | 服务器整个不可用；GitHub 上的备份还在，可以恢复到别的机器 |
| 隧道 | 用 CLI 时隧道要开着，断了要手动重开 |
| 同一个提交 | 协议不做版本协商，CLI 和后端要出自同一个提交 |
| 启动失败 | 配置写坏时 systemd 每 5 秒重启一次，日志一直报同一条错，改好就起来 |
| 备份的间隔 | 每周一份，最多丢 7 天的数据（做大改动前可以手动备份一次）；备份失败不提醒；GitHub 令牌到期前要换新的；age 私钥丢了备份就解不开 |
| 删除后的副本 | 删掉的数据一直留在已有的备份里；私钥泄露时全部历史备份都能被解开 |
| 恢复以后 | 要重开 CLI（第 15 项） |
| 令牌 | 明文存在服务器的令牌文件和 CLI 的配置文件里，靠文件权限保护 |
| 时区 | 改了服务器的时区要重启服务 |

## 12. 测试方法

沿用 ARCHITECTURE 第 5 节的做法，另外：

- `--config` 和令牌：子进程里运行 `tga cli`，主目录指向临时目录：没有 token 时的说明和退出码；`--config` 指向不存在的文件时新建它；相对路径；帮助文字。原来测自动复制的用例删掉或改成测"没有 token"。
- 写回 config.json：开着连接时手工改掉文件里的 `token` 或 `server`，再切换对话，检查手工改的还在、当前对话换了；文件写坏时不写入、状态栏有提示；同时触发两次写回，结果是后一次的；临时文件不留下。
- 退出时等写完：让写回慢一些（换掉 `rename`），检查进程在写完以后才结束。实际没有这样测：界面只能在真终端里运行，`runUi()` 测不到。改为在 `conversationSaver` 这一层测 `idle()` 会等排着的写回结束；`runUi()` 里调用它的那一行不测，收尾的改错检查也发现不了它，开发者 2026-12-09 同意。
- 连不上的原因：连一个没有监听的端口（连接被拒绝）；简易后端回 503（`后端回了 HTTP 503`）；握手卡住（已有的 TCP 代理丢掉后端发来的数据，假定时器推进 45 秒）；之后连上时原因被清除。
- Exa 的连接超时：假 Exa 新增一个选项，收到 initialize 之后的那条通知时不回应；测试参数把超时改短，检查搜索按超时出错，下一次搜索重新连接并成功。
- 关闭时的半截请求：测试里用 `net.connect` 发半截请求头不发完，再关闭后端，检查关闭在几秒内完成，不用等 60 秒。
- 后台报告的日志：`reportLine()` 导出，用构造好的各种报告检查写出的字段。
- `atomic-write.test.ts` 跟着挪到新的路径，用例不变。
- 部署、备份和恢复：在服务器上按 `deploy/README.md` 实际做一遍，没有自动测试。

## 13. 分步计划

每一步完成后都按 AGENTS.md 的收工规则自查，并在本地提交；推送、在服务器上执行命令，都先经开发者同意。

| 步 | 内容 | 验证 | 这一步完成的标准 |
|---|---|---|---|
| 1 | Linux 基线：WSL2 里跑全部测试，修 Linux 上才出现的失败；核实第 9、11 项；加 `.github/workflows/ci.yml` | WSL2 和 GitHub Actions 的结果 | 两边 check、lint、test 都通过；第 9、11 项的结论写进 STATUS |
| 2 | 部署：`deploy/tga.service` 和 `deploy/README.md` 的安装、更新、隧道部分；照着在服务器上装好，开发者手工填好配置连上；第 10 项测量；5.6 的安全检查 | 第 14 节第 5 至 8 条 | 阶段 A 的功能在云端逐项能用，服务器重启后自动起来 |
| 3 | CLI：`--config`、不再自动复制令牌、新的提示、连不上的原因、写回 config.json；`atomic-write.ts` 挪到 `shared/` | 第 14 节第 1、2 条 | 测试通过；开发者用两份配置分别连上本机和云端 |
| 4 | 后端：第 20、26、28 项；部署到服务器（也验证一遍更新的步骤） | 第 14 节第 3 条 | 测试通过；服务器上跑的是新代码 |
| 5 | 备份：`deploy/backup.sh`、两个 systemd 文件、`deploy/README.md` 的备份和恢复部分；开发者准备私有仓库、令牌和 age 密钥；装好以后手动跑一次，再实际恢复一次 | 第 14 节第 9、10 条 | 私有仓库里有加密的备份，恢复以后数据都在 |
| 6 | 收尾：SPEC（连接、CLI 配置、备份、已接受的风险、第 9 至 11 项的结论）、ARCHITECTURE（`shared/`、`deploy/`、CI、依赖方向）、STATUS、DECISIONS；对第 3、4 步的产品代码做一次改错检查；本文和本机的 `phase-b-1.html` 移到 `docs/phases/done/` | 第 14 节全部 | 第 14 节全部满足 |

## 14. 完成标准

自动测试：

1. CLI：`--config` 用指定的文件，不存在时新建；没有 token 时打印说明、退出码 1，不再从本机后端复制；令牌被拒的提示是新的；连不上时状态栏写明原因，连上后清除。
2. 写回 config.json：只换当前对话，保留手工改过的其他字段；文件有问题时不写、有提示；写回排队；退出前等写完；不留临时文件。
3. 后端：Exa 连接卡住时，搜索在超时后出错，下一次重新连接；关闭时不被半截的 HTTP 请求拖住；后台报告的日志带上对话、原因、重启次数和回调。
4. Linux：WSL2 和 GitHub Actions 上，`npm run check`、`npm run lint`、`npm test` 都通过。

手动验证（开发者，服务器上）：

5. 常驻：`systemctl status tga` 是运行中，账户是 tga；`sudo reboot` 以后自动起来；`sudo kill -9 <进程号>` 以后 5 秒内重启；回答进行中 `sudo systemctl restart tga`，重启后重新发送这次请求、重新生成回答，中断前的部分保留为一条被中断的回答。
6. 阶段 A 的功能，经隧道逐项试：
   - 发消息看流式回答，回答中按 Esc 中止，回答中再发一条；
   - `/new`、`/list`、`/switch`、`/model` 列表和切换、`/model add`；
   - bash 的 `pwd`、`uname -a` 显示服务器上的工作文件夹和 Linux；让它写一个文件再读出来、改一行；
   - 问现在几点，和服务器设的时区一致；
   - web_search 搜一个问题；web_fetch 读一个国内网页、一个要经境外网络的网页、一个 PDF；
   - 让它记住一条偏好（`edit_tga_md`），切到别的对话问它。
7. 断线：关掉隧道，CLI 显示连不上的原因；重开隧道，自动连回，内容不丢。
8. 安全：5.6 的检查全部符合。
9. 备份：手动跑一次（`sudo systemctl start tga-backup`），私有仓库里多了一份加密备份；`systemctl list-timers tga-backup` 显示下一次在周一 0 点。
10. 恢复：先备份一次，再新建一个对话，然后照 9.4 恢复：新建的对话不在了，之前的对话、TGA.md 和工作文件夹都在；重开 CLI 能接着用。

质量检查：

11. Windows 上 `npm run check`、`npm run lint`、`npm test` 都通过；第 9、10、11 项的结论写进 STATUS 和规格。
