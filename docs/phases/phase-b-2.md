# 阶段 B-2：执行环境隔离

状态：进行中。讨论和决定见 DECISIONS 2026-12-09"执行环境隔离（B-2）"，调研见 [research/agent-cloud-computer.md](../research/agent-cloud-computer.md)。

## 1. 目标

做完后：

- 服务器上，读、写、编辑、bash 四个工具都在一个 Podman 容器里执行。容器是 agent 自己的电脑：它在里面是 root，可以装软件；看不到 models.json、tga.db、令牌和 TGA.md，也看不到后端进程。
- 后端（agent 循环、对话、密钥）留在容器外。容器坏了、停了，后端照常回复，工具调用出错并说明原因。
- 容器用掉的内存、CPU、进程数和磁盘都有上限，用满也不影响后端。
- 容器能上外网，连不到阿里云的元数据服务、内网和服务器本机。
- 容器改坏了可以从镜像重建，工作文件夹保留。
- 开发者在 Windows 上照常开发和运行，工具不隔离。

## 2. 范围

| 包含 | 不包含（去向） |
|---|---|
| 后端改用 pi-env：四个工具经守护进程执行；`tga serve --sandbox` | 浏览器（B-4）。B-2 只保证容器以后装得上、放得下 |
| 容器：镜像、创建脚本、systemd 服务、资源上限、网络限制、磁盘映像 | 敏感操作确认（B-3）：往外发数据、改别的对话的文件，容器拦不住 |
| 系统提示的运行环境片段改从执行环境取（全仓审阅第 8 项） | 把执行环境搬到另一台服务器（以后需要时） |
| tga.service 的 systemd 加固 | 给 bash 用的凭据（比如 GitHub 令牌）怎么不进容器：现在没有这种凭据，有需要时再定 |
| 部署说明：安装、更新、重建、恢复；在服务器上部署并验证 | 开发者查看、接管容器的界面：现在 SSH 上去用 `podman exec` |
| 顺带：全仓审阅第 8、9、11 项，B-1 整体审查后登记的符号链接问题 | Windows 上的隔离：不做（阶段 A 已接受） |

## 3. 依据

- DECISIONS.md：
  - 2026-12-05"云端架构与传输"：每个对话有自己的工作文件夹，工具不限制访问其他文件夹；给 worker 配云电脑时只替换执行环境。
  - 2026-12-07"本地工具（A-4）"：工具用 pi 自带的 CodingTools；环境变量按名字过滤；工作文件夹路径现算、不存储。
  - 2026-12-08"网页工具（A-5）"：网页全文存在工作文件夹的 `web/`。
  - 2026-12-09"上云（B-1）"：tga 账户不能登录、不能 sudo；代码在 `/opt/tgagent`，tga 只读。
  - 2026-12-09"执行环境隔离（B-2）"：这一阶段讨论定下的决定。
  - 2026-12-09"阶段 B 增加浏览器小阶段"：B-2 要给浏览器留好位置。
- 2026-12-09 在服务器上只读查看到的：
  - 系统盘 49 GiB（ext4），已用 3.3 GiB；数据目录 512 KB。
  - 内存实际可用 3.4 GiB，已用约 670 MB，没有交换分区。
  - Ubuntu 24.04.5，内核 6.8，systemd 255。
  - AppArmor 开着，`kernel.apparmor_restrict_unprivileged_userns=1`；`/etc/apparmor.d` 里有 podman、crun、runc、rootlesskit 的配置。
  - 没有 `/dev/kvm`；没装 Podman、Docker；tga 账户没有从属用户编号；DNS 走本机的 systemd-resolved（127.0.0.53）。
- 2026-12-09 查到的事实：
  - Ubuntu 24.04 的软件源里 Podman 是 4.9.3，crun 1.14.1，slirp4netns 1.2.1（在 WSL2 的 Ubuntu-24.04 里用 `apt-cache policy` 查看）。
  - pi-env 1.5.0（npm 包）：
    - `Connection` 的 `command` 是启动守护进程的命令，后面自动加上 `serve --token <hex>`；第一次请求时才启动，断了以后下一次请求再启动。`RemoteExecutionEnv` 的选项是 `connection`、`id`、`cwd`。
    - `localDaemon()` 给出本机平台的守护进程；Linux x64 的守护进程是静态链接的，不依赖容器里的系统库。
    - 执行命令时，默认继承守护进程自己的环境变量，再加上调用方给的；工作目录必须存在；写文件时自动建上层目录（`docs/semantics.md`）。
    - 1.5.0 起，守护进程收到 SIGTERM、SIGINT、SIGHUP 时先结束它起的进程组再退出（CHANGELOG）。
  - pi-durable 1.5.0 怎么处理 `env` 函数抛错：
    - 工具调用时抛错，这次调用以出错结束，不管是哪个工具（`src/harness/tool.ts`）；
    - 准备请求时抛错，只写一条后台报告，片段拿到的执行环境是空的，请求照常进行（`src/harness/generation.ts`）。
  - Quadlet 生成的服务用 `podman run --replace --rm`，停止时还会删掉容器（[Red Hat：Quadlet](https://www.redhat.com/en/blog/quadlet-podman)）。
  - rootless Podman 在 5.0 以前默认用 slirp4netns 联网（[Arch Wiki](https://wiki.archlinux.org/title/Podman)、[Podman 博客](https://blog.podman.io/2024/10/podman-5-3-changes-for-improved-networking-experience-with-pasta/)）；slirp4netns 的 `allow_host_loopback` 默认是 false，容器连不到宿主的回环地址（[Podman 文档的 network 选项](https://sources.debian.org/src/podman/5.4.2%2Bds1-2/docs/source/markdown/options/network.md)）。
  - Ubuntu 的 `chromium-browser` 软件包只是装 snap 的过渡包（[Ubuntu 博客](https://ubuntu.com/blog/chromium-in-ubuntu-deb-to-snap-transition)）；Playwright 的官方镜像有基于 Ubuntu 24.04（noble）的（[Playwright Docker 文档](https://playwright.dev/docs/docker)）。
- 成熟产品的做法见 [research/agent-cloud-computer.md](../research/agent-cloud-computer.md)，这里只列直接照着做的：
  - OpenClaw、Hermes：agent 循环和密钥在宿主，文件工具和命令一起进容器；容器长期保留，数据目录挂在容器外，升级就是从镜像重建。
  - OpenClaw：沙箱后端出错时不退回宿主执行；进程数上限默认 1024。
  - Hermes：容器去掉不需要的特权；名字含 KEY、TOKEN、SECRET、PASSWORD 的环境变量不进容器。
  - Grok Bot：一个账户一台电脑，所有 Bot 共用；重置时清掉自己装的软件，工作区保留。
- 阶段 A 全仓审阅（[reviews/2026-12-08-phase-a.md](../reviews/2026-12-08-phase-a.md)）第 8、9、11 项；B-1 整体审查（[reviews/2026-12-09-b-1.md](../reviews/2026-12-09-b-1.md)）第 2 条修复后登记的符号链接问题（STATUS 的 B-2 顺带）。

## 4. 改动的文件

| 文件 | 改动 |
|---|---|
| `package.json`、`package-lock.json` | 新增 `@earendil-works/pi-env` 1.5.0 |
| `src/server/execution-env.ts` | 重写：pi-env 的连接、两种模式的执行环境 |
| `src/server/serve-command.ts`、`serve.ts` | `--sandbox <容器名>`；建连接、关闭时断开；启动信息多一行 |
| `src/server/harness.ts` | `env` 改成新的执行环境 |
| `src/server/extension.ts` | 片段 `environment` 从执行环境取系统和工作文件夹；容器模式的新文字 |
| `deploy/sandbox/Containerfile`（新） | 容器的镜像 |
| `deploy/sandbox/create.sh`（新） | 创建容器，部署和测试共用 |
| `deploy/tga-sandbox.service`（新） | 容器的 systemd 服务：资源上限、网络限制 |
| `deploy/tga.service` | 加 `--sandbox tga-sandbox`、和容器服务的先后；最后一步加加固选项 |
| `deploy/README.md` | 安装 Podman、磁盘映像、镜像、容器、更新、重建、检查、恢复 |
| `.github/workflows/ci.yml` | 跑测试前构建镜像 |
| `test/` | 现有的工具测试改走 pi-env；新增容器模式的测试（只在 Linux 上跑） |
| `docs/SPEC.md`、`ARCHITECTURE.md`、`STATUS.md` | 随每一步更新 |

## 5. 整体结构

```
服务器（Ubuntu 24.04）
├─ tga.service（tga 账户）：tga serve --sandbox tga-sandbox
│    agent 循环、各个对话、web_search、web_fetch 的联网、edit_tga_md
│    数据目录：tga.db、models.json、令牌、TGA.md
│        │
│        │ podman exec --interactive tga-sandbox /opt/pi-env/pi-env
│        │ （标准输入输出上跑 pi-env 的协议，整个后端一条连接）
│        ▼
└─ tga-sandbox.service（tga 账户，rootless Podman 的容器 tga-sandbox）
     pi-env 守护进程：读、写、编辑、bash 都在这里执行
     /workspace    ← 挂载 <数据目录>/workspace（在磁盘映像上）
     /opt/pi-env   ← 只读挂载 node_modules 里的守护进程
     其余是容器自己的系统：镜像加可写层
     上限：内存 2 GiB、CPU 1.5 核、进程 1024；磁盘映像 20 GiB
     网络：能上外网；连不到元数据服务、内网和服务器本机
```

- 容器里的 root 对应服务器上的 tga 账户（用户命名空间），不是服务器的 root。
- 后端只做一件和容器有关的事：用 `podman exec` 在容器里启动守护进程。容器的创建、启动、上限都不归后端管。
- 守护进程由后端启动、随后端结束；容器由 systemd 管，一直开着。

## 6. 后端的改动

### 6.1 两种模式

| | 容器模式 | 本机模式 |
|---|---|---|
| 怎么选 | `tga serve --sandbox <容器名>` | 不带 `--sandbox` |
| 用在哪 | 服务器 | 开发者的电脑、大部分测试 |
| 守护进程怎么启动 | `podman exec --interactive <容器名> /opt/pi-env/pi-env` | 直接启动 pi-env 包里本机平台的守护进程（`localDaemon()`） |
| 工作文件夹 | 容器里的 `/workspace/<对话编号>` | `<数据目录>/workspace/<对话编号>`，和现在一样 |
| 命令的环境变量 | 容器自己的，没有后端的任何变量 | 后端环境变量过滤后的副本，规则和现在一样（去掉名字含 KEY、TOKEN、SECRET、PASSWORD 的） |
| 隔离 | 有 | 没有 |
| 系统提示 | 6.3 的新文字 | 现在的文字不变 |

两种模式共用的做法：

- 整个后端一条 pi-env 连接，所有对话共用。第一次用到工具时才启动守护进程；守护进程退出或连接断了，下一次操作时重新启动。这是 pi-env 自带的。
- `env` 函数每次返回一个新的执行环境对象，只记下连接和这个对话的工作文件夹，不做任何读写，所以不会抛错。原因：pi-durable 在每次工具调用前都调它，它一抛错，这次调用就出错，连不用执行环境的 web_search 和 `edit_tga_md` 也跟着出错。
- 执行命令前，先让守护进程确保这个对话的工作文件夹存在；写文件时守护进程自己建上层目录。后端自己不再建文件夹。
- 执行环境的 `id`：容器模式是 `tga-sandbox:<容器名>`，本机模式是 `tga-local`。pi-durable 的写和编辑按 `id` 加路径排队，这一点不变。
- 工具的定义、执行顺序、超时、输出上限都不变（SPEC 3.10）。

### 6.2 命令

`tga serve [--data <目录>] [--port <端口>] [--sandbox <容器名>]`

- 容器名只能由字母、数字、下划线、点和减号组成，开头是字母或数字。不符合时和其他参数错误一样：打印原因和用法，退出码 1。
- 不是 Linux 的系统上带 `--sandbox`：打印"--sandbox 只支持 Linux"，退出码 1。
- 启动时不检查容器在不在、能不能用：容器不可用时后端也要能启动（6.5）。
- 启动信息多一行：`执行环境：容器 tga-sandbox`，或者 `执行环境：本机，不隔离`。

### 6.3 系统提示

片段 `environment` 改从本次请求的执行环境取系统和工作文件夹（pi-durable 交给片段的参数里有执行环境），不再自己按后端主机算。执行环境对象上带着系统名和工作文件夹，取它们不用访问容器。

容器模式的内容：

```
系统：Linux。这是专门给你用的一台电脑（容器），你是 root，可以自己安装软件（apt、pip、npm 等）。这台电脑重建时，装过的软件和 /workspace 以外的文件都会清掉，/workspace 里的文件保留。
工作文件夹：/workspace/41。bash 在这里执行，读写文件时的相对路径也从这里算起。/workspace 下的其他文件夹是别的对话的工作文件夹，改动或删除它们之前，先问用户。
时间：用户每条消息开头的方括号里是这条消息的发送时间（日期、星期、时分和时差，按 <系统时区> 时区）。要知道现在的准确时间，用 bash 运行 date。回复里不要加这种标记。
```

- 不再写"不要读取数据目录"：容器里看不到它。
- 容器的时区和服务器一致（7.2 的 `--tz=local`），`date` 和时间标记对得上。
- 本机模式的内容和现在一样（SPEC 3.11），包括 Windows 上的 Git Bash 和路径写法。
- 片段拿不到执行环境时（正常不会发生）抛错，pi-durable 沿用这个对话已经显示的内容。
- 服务器上换成容器模式以后，每个对话下一次请求时写一条新的 `pi.system`，和以前改数据目录时一样。

### 6.4 工作文件夹和网页全文

- 容器模式下，模型看到的路径都是容器里的：工作文件夹 `/workspace/<编号>`，网页全文 `/workspace/<编号>/web/<任务编号>-<主机名>.md`。web_fetch 本来就经执行环境写全文，代码不用改；截断说明里写的仍是相对路径 `web/<文件名>`。
- bash 输出超长时的完整输出，由守护进程写在它所在系统的临时文件夹：容器模式下是容器里的 `/tmp`，模型用 read 读得到；重建容器时清掉。
- 读、写、编辑访问的是容器里的文件系统。服务器上的路径（比如 `/home/tga/...`）在容器里不存在，读它得到"找不到文件"。

### 6.5 容器不可用时

容器没启动、被删了、Podman 出错，都算不可用。

- 后端照常启动、照常回复。
- 读、写、编辑、bash 的调用以出错结束，模型和 CLI 都看得到原因，能看出是执行环境连不上。web_fetch 要存全文时，结果里写"全文没能保存：<原因>"（现有的行为）。web_search、不用存全文的 web_fetch 和 `edit_tga_md` 不受影响。
- 不退回到在服务器上直接执行。
- 后端日志记一行原因（Podman 或守护进程给的第一行，截到 200 个字符），不记工具的参数和输出。
- 容器恢复以后，下一次工具调用自动连上，不用重启后端。

### 6.6 关闭

- 正常关闭：关闭 Harness（中止正在执行的工具）之后，断开 pi-env 的连接，守护进程结束它起的所有命令再退出。启动失败时也断开。顺序和 Exa 的连接一样。
- 后端被强行结束：systemd 结束 tga.service 里的所有进程，`podman exec` 跟着结束，守护进程发现连接断了就退出，并结束它起的命令。第 1 步原型里确认；确认以后，规格第 8 节"后端被强行结束时，正在执行的命令可能留在后台继续运行"在容器模式下不再成立。

## 7. 容器

### 7.1 镜像

`deploy/sandbox/Containerfile`，在服务器上用 `podman build` 构建，镜像名 `tga-sandbox`。

- 基础镜像 `ubuntu:24.04`：和服务器、WSL2、GitHub Actions 同一个版本。
- 预装：ca-certificates、curl、wget、git、jq、unzip、zip、xz-utils、file、less、nano、procps、iproute2、iputils-ping、dnsutils、python3、python3-pip、python3-venv、nodejs、npm、ripgrep、sqlite3、tzdata。其余的 agent 自己装。
- 环境变量：`LANG=C.UTF-8`；`PIP_BREAK_SYSTEM_PACKAGES=1`（Ubuntu 24.04 默认不让 pip 装到系统的 Python 里，这是 agent 自己的电脑，放开）。
- 不装浏览器。Ubuntu 的 chromium 软件包是 snap，容器里用不了；B-4 用 Playwright 自带的 Chromium，它支持 Ubuntu 24.04。
- 守护进程不放进镜像，创建容器时从 `node_modules` 只读挂进来，版本总和后端装的 pi-env 一致。

### 7.2 创建

`deploy/sandbox/create.sh <容器名> <工作文件夹在服务器上的路径>`，以 tga 的身份运行，只创建、不启动。部署和测试共用。参数：

| 参数 | 作用 |
|---|---|
| `--name <容器名>` | 后端和 systemd 按名字找它 |
| `--tz=local` | 容器的时区和服务器一致 |
| `--init` | 容器里的 1 号进程负责回收结束了的子进程 |
| `--volume <工作文件夹>:/workspace` | 唯一挂进来的可写目录 |
| `--volume <仓库>/node_modules/@earendil-works/pi-env/bin/pi-env-linux-<架构>:/opt/pi-env:ro` | 守护进程，只读 |
| `--workdir /workspace` | 默认目录 |
| `--network slirp4netns` | 独立的网络，能上外网，连不到服务器的回环地址 |
| 镜像 `tga-sandbox`，命令 `sleep infinity` | 容器一直开着，等后端来启动守护进程 |

不做的：不映射端口；不加 `--privileged` 和额外的权限；不挂 Podman 的套接字；不传后端的环境变量。

### 7.3 保留与重建

| 操作 | 装的软件、家目录、`/tmp` | `/workspace` | 正在运行的进程 |
|---|---|---|---|
| 容器停止再启动（`systemctl restart tga-sandbox`、服务器重启） | 还在 | 还在 | 没了 |
| 重建（删掉容器，再运行 `create.sh`） | 清掉，回到镜像的样子 | 还在 | 没了 |
| 改了 Containerfile | 重新构建镜像，再重建 | 还在 | 没了 |

- 不用 Quadlet：它每次启动都新建容器、停止时删掉，装的软件留不住。改用普通的 systemd 服务，启动和停止的是同一个容器。
- 重建以后，agent 用命令行登录过的账号也没了，要重新登录。
- 常用的软件想在重建后还在，就加进 Containerfile。

### 7.4 磁盘映像

- 在系统盘上建一个 20 GiB 的文件 `/var/lib/tga-sandbox.img`（预先占满），格式化成 ext4，开机时自动挂到 `/var/lib/tga-sandbox`（`/etc/fstab`）。
- 里面两个目录，都归 tga：
  - `storage/`：Podman 的存储（镜像、容器的可写层）。在 tga 的 `~/.config/containers/storage.conf` 里把存储位置指到这里。
  - `workspace/`：工作文件夹。再用一条绑定挂载把它挂到 `/home/tga/.tgagent/server/workspace`（也写进 `/etc/fstab`），所以工作文件夹的路径不变，备份脚本不用改。
- 安装时，把服务器上现有的工作文件夹搬进去。
- 容器服务启动前检查 `/home/tga/.tgagent/server/workspace` 确实是挂载点，不是就不启动：免得映像没挂上时，文件写到系统盘上。
- 写满时：容器里写文件报"磁盘已满"，系统盘、tga.db 和后端不受影响。清理办法：让 agent 删文件，或者重建容器。

### 7.5 systemd 服务和资源上限

首选的做法（第 1 步原型确认，备选见第 8 节）：`deploy/tga-sandbox.service` 是系统服务，以 tga 账户运行。

- 启动：`podman start --attach tga-sandbox`；停止：`podman stop tga-sandbox`。出错退出时重启，开机自启。
- 上限写在这个服务上，由 systemd 管，容器里的 root 改不了：`MemoryMax=2G`、`CPUQuota=150%`、`TasksMax=1024`。
- 超过内存上限时，内核结束容器里占内存最多的进程，后端不受影响。
- `tga.service`：`ExecStart` 加上 `--sandbox tga-sandbox`；排在容器服务之后启动，但不依赖它（容器起不来，后端也要起来）。

### 7.6 网络

容器里发出的连接，到下面这些地址的一律挡住；其余放行：

| 类别 | IPv4 | IPv6 |
|---|---|---|
| 内网 | 10.0.0.0/8、172.16.0.0/12、192.168.0.0/16 | fc00::/7 |
| 运营商级 NAT 网段（阿里云的元数据服务 100.100.100.200 和内部服务在这里） | 100.64.0.0/10 | |
| 链路本地 | 169.254.0.0/16 | fe80::/10 |

- 服务器本机：容器有自己的回环地址，和服务器的不相通；slirp4netns 默认不让容器连服务器的回环地址，所以连不到 127.0.0.1:7420。
- 容器的域名解析走 slirp4netns 自带的转发（10.0.2.3），它用到的那一小段地址要单独放行。
- 不做域名白名单。
- 首选的做法：`tga-sandbox.service` 上的 `IPAddressDeny=`、`IPAddressAllow=`。备选见第 8 节。

### 7.7 更新、查看和重建

写进 `deploy/README.md`：

- 更新代码：`git pull`、`npm ci --omit=dev` 以后，容器服务和后端都重启。`npm ci` 会换掉 `node_modules`，容器要重启才挂得上新的守护进程。容器重启不丢软件。
- 查看容器里的情况：`sudo -u tga podman exec -it tga-sandbox bash`（要带的环境变量随原型结果写进说明）。
- 重建：停容器服务，删容器，运行 `create.sh`，启动服务。
- 常用检查表里加：容器服务的状态和上限、后端的启动信息里是"容器 tga-sandbox"、映像的使用量。

## 8. 第 1 步原型要确认的事

在 WSL2 的 Ubuntu-24.04 里做，建一个和服务器一样的系统账户（没有密码、不能登录）。原型的脚本放在临时目录，不进仓库。每项有首选和备选；首选不成立时，先和开发者说明再换备选，结果回填到本文对应的小节。

| # | 要确认的 | 首选 | 备选 |
|---|---|---|---|
| 1 | 不能登录的系统账户能不能运行 rootless Podman | 分配从属用户编号（`/etc/subuid`、`/etc/subgid`），系统服务里指定 Podman 的运行目录 | 给 tga 开 linger，容器放在 tga 的用户级 systemd 里 |
| 2 | 后端所在的服务能不能对另一个服务里的容器 `podman exec` | 两个服务用同一个运行目录和存储配置 | 同上，改用用户级 systemd |
| 3 | 经 `podman exec` 启动的命令算不算在容器服务的上限里 | 容器服务带 `Delegate=yes`，容器有自己的 cgroup，`podman exec` 的进程进这个 cgroup；用耗内存、不停开进程的命令实测 | 上限改用 Podman 自己的 `--memory`、`--cpus`、`--pids-limit` |
| 4 | 四个工具经 `podman exec` 里的守护进程都正常 | pi-durable 的读、写、编辑、bash 各跑一遍：5 MB 的文件和二进制内容、超时和中止结束整个进程树、输出超长时的完整输出文件 | 没有；不成立就停下来重新讨论 |
| 5 | 隔离 | 容器里读不到服务器的数据目录；`/proc` 里只有容器的进程；`date` 和服务器一致 | 没有 |
| 6 | 保留 | apt 装的软件：停止再启动后还在，重建后没了；`/workspace` 一直在 | 没有 |
| 7 | 后端被强行结束后，守护进程和它起的命令都结束 | 实测 `kill -9` | 结束不了的话，守护进程启动时先清掉上一个；写进已接受的风险 |
| 8 | 网络 | 能上外网、能解析域名；连不到服务器回环地址上的监听；`IPAddressDeny=` 挡得住内网地址（WSL2 里用 Windows 主机的内网地址试），同时不妨碍域名解析 | nftables 按 tga 的用户编号挡这些网段（后端自己也不需要访问它们） |
| 9 | 磁盘映像 | 回环挂载加绑定挂载；把映像写满，系统盘不受影响，`podman exec` 还能用 | 写满后 `podman exec` 用不了的话，把 Podman 的状态库放回系统盘 |
| 10 | 容器不可用时 pi-env 给出的出错说明 | 看得出是执行环境连不上，直接用 | 看不出时，在执行环境这一层把连接类的失败改写成"执行环境不可用：<原因>" |
| 11 | pi-env 交出的诊断输出里有没有文件内容、命令输出 | 没有，每行截到 200 个字符记进后端日志 | 有的话，只在启动失败时记第一行 |
| 12 | 加分项：让容器里的 root 对应一个读不了 tga 文件的用户编号 | Podman 的用户编号映射选项；这样逃出容器也读不到数据目录 | 做不到就用默认的映射（容器里的 root 对应 tga），写进已接受的风险 |
| 13 | Windows 上的本机模式 | 现有的工具测试经 pi-env 的 Windows 守护进程全部通过（第 2 步里确认） | 有问题的话，Windows 上保留现在的 `NodeExecutionEnv`，只在 Linux 上用 pi-env |

AppArmor 在 WSL2 里测不出来（内核没开）。服务器上已确认有 Podman 的配置文件；实际能不能跑，第 4 步在服务器上装好后第一件事就验证。

## 9. tga.service 的加固

放在第 5 步。先用 `systemd-analyze security tga` 看现状，再逐项加，每加一项都验证后端的功能和 `podman exec` 正常，妨碍的去掉并记下原因。

- 打算加的：`NoNewPrivileges`、`ProtectSystem=strict`（只放开数据目录、Podman 的运行目录和存储）、`PrivateTmp`、`PrivateDevices`、`ProtectKernelTunables`、`ProtectKernelModules`、`ProtectKernelLogs`、`ProtectControlGroups`、`ProtectClock`、`ProtectHostname`、`RestrictSUIDSGID`、`RestrictRealtime`、`LockPersonality`、`SystemCallArchitectures=native`、空的 `CapabilityBoundingSet`。
- 不加的：`RestrictNamespaces`（`podman exec` 要进入容器的命名空间）、`MemoryDenyWriteExecute`（Node 的即时编译要用可写可执行的内存）。
- 另外调整内存不足时的先后：后端最后被结束，容器先被结束（`OOMScoreAdjust`）。

加固防的是后端自己出问题的情况，是多一层保险；工具已经在容器里，不靠它隔离。

## 10. 备份和恢复

- 备份的内容和脚本不变：工作文件夹的路径没变。不备份容器的可写层，装的软件不进备份。
- 恢复的步骤要改：工作文件夹成了挂载点，不能再整个改名。新的步骤写进 `deploy/README.md`：停两个服务，卸下绑定挂载，把映像里的 `workspace/` 和数据目录各自改名留着，解开备份，把备份里的工作文件夹搬进映像，重新挂上，改好归属，启动。
- 新步骤在 WSL2 里照着走一遍。

## 11. 边界与已接受的风险

| 项 | 说明 |
|---|---|
| 共用内核 | 容器和服务器共用内核，内核有漏洞时可能逃出容器。逃出来是 tga 账户，读得到数据目录（第 8 节第 12 项做成的话读不到）。开发者接受；以后需要时把执行环境搬到另一台机器 |
| 容器里是 root | agent 能改容器里的一切，能用到的内核功能比普通用户多。开发者定 |
| 对话之间不隔离 | 所有对话共用一个容器，一个对话能读写别的对话的工作文件夹，只有系统提示里的一句软约束 |
| 往外发数据 | 容器能上外网，模型看得到的内容（对话、工作文件）能被它发出去。留给 B-3 |
| 弄坏工作文件夹 | agent 能删掉、改坏 `/workspace` 里的文件，靠每周的备份找回 |
| 装的软件 | 重建容器后没了；不进备份 |
| 容器不可用 | 四个工具都出错，直到容器恢复；没有提醒，开发者从工具的出错说明里看到 |
| 磁盘映像固定 20 GiB | 从系统盘划走，用不完也占着；要扩大得手工操作 |
| 内存 | 容器最多 2 GiB，系统和后端剩约 1.4 GiB，没有交换分区。B-4 加浏览器时再评估 |
| 本机模式不隔离 | 开发者的电脑上、不带 `--sandbox` 时，工具以运行后端的账户执行，和阶段 A 一样 |
| 忘了带 `--sandbox` | 服务器上的服务文件漏了这个选项时，工具不隔离；启动信息和常用检查表里看得出来 |
| 系统提示更新 | 服务器换成容器模式后，每个对话下一次请求写一条 `pi.system`；用不支持中途系统消息的模型时，缓存失效一次 |
| 更新要重启容器 | 更新代码后容器也要重启，agent 在里面运行的进程会被结束 |
| 境外网络 | 容器访问境外网站，靠开发者在服务器上配的系统层面的网络；第 4 步在服务器上验证 |

## 12. 测试方法

沿用 ARCHITECTURE 第 5 节的做法，另外：

- 现有的工具、系统提示、网页全文的测试不带 `--sandbox`，走本机模式，在 Windows、WSL2、GitHub Actions 上都跑，断言不变。
- 执行环境：
  - 本机模式的环境变量过滤、执行命令前建工作文件夹、执行环境对象上的系统名和工作文件夹；
  - 守护进程被结束后，下一次调用自动重新启动；
  - 后端关闭后守护进程不在了。
- 命令行：`--sandbox` 的解析、不合规的容器名、非 Linux 上的报错、启动信息里的那一行。
- 容器模式（`sandbox.test.ts`，只在 Linux 上跑；Linux 上没有 Podman 或没构建镜像时直接失败，不跳过）。每个测试文件用 `create.sh` 建一个自己的容器，工作文件夹指向临时目录，测完删掉：
  - bash 和 read 读不到测试数据目录里的 models.json、tga.db；
  - `/proc` 里看不到后端进程；
  - 写的文件出现在临时目录里对应的位置；bash 的当前目录是 `/workspace/<编号>`；
  - 系统提示是容器模式的文字；
  - web_fetch 存的全文能用 read 读到；
  - 停掉容器：工具调用出错，回答照常结束，web_search 照常能用；再启动容器，下一次调用恢复。
- 不做自动测试、在 WSL2 和服务器上手工或用脚本验证的：systemd 服务、资源上限、网络限制、磁盘映像、加固、恢复步骤。验证方法写进 ARCHITECTURE 的部署一节。
- 收尾时对这一阶段的产品代码做一次改错检查。

## 13. 分步计划

每一步完成后都按 AGENTS.md 的收工规则自查，并在本地提交；推送、在服务器上执行命令，都先经开发者同意。

| 步 | 内容 | 验证 | 这一步完成的标准 |
|---|---|---|---|
| 1 | 原型：在 WSL2 里装 Podman，逐项确认第 8 节；把结论回填本文 | 第 8 节每项的实测结果 | 每项有结论；和首选不同的已经和开发者确认；本文更新 |
| 2 | 后端改用 pi-env（本机模式）：加依赖，重写执行环境，片段改从执行环境取，关闭时断开连接 | 第 14 节第 1、2 条 | Windows、WSL2、GitHub Actions 上测试都通过；工具的行为和现在一样 |
| 3 | 容器模式：`--sandbox`，容器里的路径和新的系统提示，Containerfile，`create.sh`，容器模式的测试，CI 里构建镜像 | 第 14 节第 3、4 条 | WSL2 和 GitHub Actions 上容器模式的测试通过 |
| 4 | 部署：`tga-sandbox.service`、磁盘映像、网络限制、`deploy/README.md`；先在 WSL2 里照着装一遍（包括恢复步骤），再在服务器上装 | 第 14 节第 5 至 9 条 | 服务器上工具在容器里执行，完成标准里服务器上的各条都符合 |
| 5 | 加固：`tga.service` 的加固选项和内存不足时的先后 | 第 14 节第 10 条 | 服务器上加固以后功能都正常 |
| 6 | 收尾：规格、架构说明、STATUS；改错检查；本文和 `phase-b-2.html` 移到 `docs/phases/done/` | 第 14 节全部 | 第 14 节全部满足 |

## 14. 完成标准

自动测试：

1. 本机模式：现有的工具、系统提示、网页工具的测试全部通过，断言不变；环境变量过滤照旧。
2. 连接：守护进程被结束后，下一次调用自动恢复；后端关闭后守护进程不在了。
3. 容器模式（Linux）：读不到数据目录里的文件，看不到后端进程；文件落在挂载的工作文件夹里；系统提示是新的文字；网页全文能接着读；容器停掉时工具出错、回答照常、web_search 照常，容器恢复后自动连上。
4. 命令行：`--sandbox` 的各种情况；启动信息写明执行环境。

手动验证（服务器上，开发者和我一起）：

5. 隔离：在对话里让模型用 read 和 bash 去读 models.json、tga.db、令牌、TGA.md，都读不到；`ps` 看不到后端进程；`/proc` 里读不到后端的环境变量。
6. 网络：容器里能访问国内和境外的网站、能 `apt update`、`pip install`；连不上 100.100.100.200、服务器的内网地址和 127.0.0.1:7420。
7. 正常工作：读、写、编辑、bash 照常；web_fetch 读一个长网页，再用 read 接着读全文；`date` 和时间标记一致。
8. 保留和重建：apt 装一个软件，重启容器后还在，重建后没了，工作文件夹里的文件一直在；服务器重启后容器和后端都自己起来。
9. 上限和故障：
   - 容器里分别跑耗内存的命令、不停开进程的命令、写满磁盘的命令，这期间在 CLI 里发消息，后端照常回复；
   - 停掉容器服务，工具出错并说明原因，回答照常；启动后自动恢复；
   - 回答进行中强行结束后端，容器里没有留下它起的命令。
10. 加固：`systemd-analyze security tga` 的结果比加固前好；第 5 至 9 条里和后端有关的重新试一遍，都正常。

质量检查：

11. Windows、WSL2、GitHub Actions 上 `npm run check`、`npm run lint`、`npm test` 都通过。
12. 全仓审阅第 8、9、11 项和符号链接的问题，在容器模式下各有结论，写进规格。
13. 规格、架构说明、部署说明和实际一致；恢复步骤在 WSL2 里走过一遍。
