# 阶段 B-2：执行环境隔离

状态：已完成（2026-12-09），已归档。本文只作历史记录，不作为开发依据：当前行为以 [SPEC.md](../../SPEC.md) 为准，代码怎么组织以 [ARCHITECTURE.md](../../ARCHITECTURE.md) 为准，服务器上怎么装、怎么操作以 [deploy/README.md](../../../deploy/README.md) 为准。讨论和决定见 DECISIONS 2026-12-09"执行环境隔离（B-2）"和它后面的"原型以后的调整""部署时的调整"，调研见 [research/agent-cloud-computer.md](../../research/agent-cloud-computer.md)。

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
- 成熟产品的做法见 [research/agent-cloud-computer.md](../../research/agent-cloud-computer.md)，这里只列直接照着做的：
  - OpenClaw、Hermes：agent 循环和密钥在宿主，文件工具和命令一起进容器；容器长期保留，数据目录挂在容器外，升级就是从镜像重建。
  - OpenClaw：沙箱后端出错时不退回宿主执行；进程数上限默认 1024。
  - Hermes：容器去掉不需要的特权；名字含 KEY、TOKEN、SECRET、PASSWORD 的环境变量不进容器。
  - Grok Bot：一个账户一台电脑，所有 Bot 共用；重置时清掉自己装的软件，工作区保留。
- 阶段 A 全仓审阅（[reviews/2026-12-08-phase-a.md](../../reviews/2026-12-08-phase-a.md)）第 8、9、11 项；B-1 整体审查（[reviews/2026-12-09-b-1.md](../../reviews/2026-12-09-b-1.md)）第 2 条修复后登记的符号链接问题（STATUS 的 B-2 顺带）。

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
| `deploy/sandbox/tga-sandbox.service`（新） | 容器的服务，装在 tga 的用户级 systemd 里 |
| `deploy/sandbox/user-limits.conf`（新） | 加在 `user@<tga 的用户编号>.service` 上的资源上限和网络限制 |
| `deploy/tga.service` | 加 `--sandbox tga-sandbox` 和 Podman 要的运行目录；最后一步加加固选项 |
| `deploy/README.md` | 安装 Podman、磁盘映像、镜像、容器、更新、重建、检查、恢复 |
| `.github/workflows/ci.yml` | 跑测试前构建镜像 |
| `test/` | 现有的工具测试改走 pi-env；新增容器模式的测试（只在 Linux 上跑） |
| `docs/SPEC.md`、`ARCHITECTURE.md`、`STATUS.md` | 随每一步更新 |

## 5. 整体结构

```
服务器（Ubuntu 24.04）
├─ tga.service（系统服务，tga 账户）：tga serve --sandbox tga-sandbox
│    agent 循环、各个对话、web_search、web_fetch 的联网、edit_tga_md
│    数据目录：tga.db、models.json、令牌、TGA.md
│        │
│        │ podman exec --interactive tga-sandbox /opt/pi-env/pi-env
│        │ （标准输入输出上跑 pi-env 的协议，整个后端一条连接）
│        ▼
└─ user@<tga 的用户编号>.service（tga 的用户级 systemd，开机自启）
     上限和网络限制加在这个服务上，由 root 的 systemd 管：
       内存 2 GiB、CPU 1.5 核、进程 1024；连不到元数据服务、内网和服务器本机
     └─ tga-sandbox.service（用户级服务）：rootless Podman 的容器 tga-sandbox
          pi-env 守护进程：读、写、编辑、bash 都在这里执行
          /workspace    ← 挂载磁盘映像里的 workspace/（它另有一个入口挂在 <数据目录>/workspace，备份从那里读）
          /opt/pi-env   ← 只读挂载 node_modules 里的守护进程
          其余是容器自己的系统：镜像加可写层；磁盘映像 20 GiB
```

- 容器里的 root 对应服务器上的 tga 账户（用户命名空间），不是服务器的 root。
- 后端只做一件和容器有关的事：用 `podman exec` 在容器里启动守护进程。容器的创建、启动、上限都不归后端管。
- 守护进程由后端启动、随后端结束；容器由 tga 的用户级 systemd 管，一直开着。
- 用户级 systemd 是每个账户自己的一个 systemd，管这个账户名下的服务。给 tga 开了 linger（账户没人登录时它也开着）以后，它随服务器开机启动。容器和 `podman exec` 起的进程都在它名下，所以上限和网络限制加在它上面就全管住了。为什么不把容器直接做成系统服务，见 8.1。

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
- 读、写、编辑、bash 的调用以出错结束，出错说明是"执行环境不可用：<原因>"，模型和 CLI 都看得到。web_fetch 要存全文时，结果里写"全文没能保存：执行环境不可用：<原因>"（现有的行为加上新的说明）。web_search、不用存全文的 web_fetch 和 `edit_tga_md` 不受影响。
  - 原型里 pi-env 原样给出的是"pi-env exited with code 255 before it was ready"加几行 Podman 的输出，看不出是执行环境的问题（8.2 第 10 项），所以改写。
  - 改写放在连接这一层：守护进程启动不了、连接中途断了，都算"不可用"，所有操作的出错说明一起变。<原因>取 Podman 输出里最后一个 `Error:` 开头的行；没有时取最后一行；再没有就取 pi-env 自己那句的第一行。截到 200 个字符。
  - 本机模式下守护进程启动不了时也是这句话。
- 不退回到在服务器上直接执行。
- 后端日志：pi-env 交出的诊断输出（守护进程和 Podman 写到标准错误的内容）每行记一条，开头写"执行环境："，截到 200 个字符。平时没有输出；容器不可用时是 Podman 的报错。不记工具的参数和输出。
- 容器恢复以后，下一次工具调用自动连上，不用重启后端。

### 6.6 关闭

- 正常关闭：关闭 Harness（中止正在执行的工具）之后，断开 pi-env 的连接，守护进程结束它起的所有命令再退出。启动失败时也断开。顺序和 Exa 的连接一样。
- 后端被强行结束：`podman exec` 的标准输入随之关闭，它跟着结束，守护进程发现连接断了就退出，并结束它起的命令。原型里 `kill -9`、`systemctl stop`、正常断开三种情况都试过：2 秒内容器里的守护进程和它起的命令（包括放到后台的）都没了（8.2 第 7 项）。所以规格第 8 节"后端被强行结束时，正在执行的命令可能留在后台继续运行"在容器模式下不再成立。

## 7. 容器

### 7.1 镜像

`deploy/sandbox/Containerfile`，在服务器上用 `podman build` 构建，镜像名 `tga-sandbox`。

- 基础镜像 `docker.io/library/ubuntu:24.04`：和服务器、WSL2、GitHub Actions 同一个版本。Ubuntu 的 Podman 没有配默认的镜像仓库，名字要写全。
- 预装：ca-certificates、curl、wget、git、jq、unzip、zip、xz-utils、file、less、nano、procps、iproute2、dnsutils、python3、python3-pip、python3-venv、nodejs、npm、ripgrep、sqlite3、tzdata。其余的 agent 自己装。apt 只装必需的依赖（`--no-install-recommends`）。原型里构建出来是 459 MB，用了 3 分半钟。
- 不装 ping：容器里用不了（见 7.2）。
- 环境变量：
  - `LANG=C.UTF-8`；
  - `PIP_BREAK_SYSTEM_PACKAGES=1`：Ubuntu 24.04 默认不让 pip 装到系统的 Python 里，这是 agent 自己的电脑，放开；
  - `PIP_ROOT_USER_ACTION=ignore`：不然 pip 每次都警告"不要用 root 运行"。
- 不装浏览器。Ubuntu 的 chromium 软件包是 snap，容器里用不了；B-4 用 Playwright 自带的 Chromium，它支持 Ubuntu 24.04。
- 守护进程不放进镜像，创建容器时从 `node_modules` 只读挂进来，版本总和后端装的 pi-env 一致。

### 7.2 创建

`deploy/sandbox/create.sh <容器名> <工作文件夹在服务器上的路径>`，以 tga 的身份运行，只创建、不启动。部署和测试共用。参数：

| 参数 | 作用 |
|---|---|
| `--name <容器名>` | 后端和 systemd 按名字找它 |
| `--tz=local` | 容器的时区和服务器一致 |
| `--init` | 容器里的 1 号进程负责回收结束了的子进程 |
| `--volume <工作文件夹>:/workspace` | 唯一挂进来的可写目录。服务器上给的是磁盘映像里的 `/var/lib/tga-sandbox/workspace`（7.4） |
| `--volume <仓库>/node_modules/@earendil-works/pi-env/bin/pi-env-linux-<架构>:/opt/pi-env:ro` | 守护进程，只读 |
| `--workdir /workspace` | 默认目录 |
| `--network slirp4netns` | 独立的网络，能上外网，连不到服务器的回环地址 |
| 镜像 `tga-sandbox`，命令 `sleep infinity` | 容器一直开着，等后端来启动守护进程 |

不做的：不映射端口；不加 `--privileged` 和额外的权限；不挂 Podman 的套接字；不传后端的环境变量。

原型里看到的：

- 容器里的环境变量只有 `HOME=/root`、`LANG`、`PATH`、镜像里设的两个 pip 变量和 Podman 加的 `container=podman`。
- 容器里的 root 有 Podman 默认给的那些权限（改文件归属、绑定低端口等 11 项），没有挂载文件系统、改网络配置、发原始数据包的权限；`/sys/fs/cgroup` 是只读的，改不了自己的上限。
- ping 用不了：ping 要发原始数据包的权限（`NET_RAW`），Podman 默认不给；原型里（WSL2）内核的 `ping_group_range` 设置也不让 slirp4netns 代发 ICMP。不为它加权限、改内核设置，查网络通不通用 curl。
- Podman 第一次运行时，把当时的运行目录记进它的存储里，以后换目录就不认。所以 tga 的 Podman 从第一条命令起，都要带着 `XDG_RUNTIME_DIR=/run/user/<tga 的用户编号>`（7.5）。

### 7.3 保留与重建

| 操作 | 装的软件、家目录、`/tmp` | `/workspace` | 正在运行的进程 |
|---|---|---|---|
| 容器停止再启动（重启容器服务、服务器重启） | 还在 | 还在 | 没了 |
| 重建（删掉容器，再运行 `create.sh`） | 清掉，回到镜像的样子 | 还在 | 没了 |
| 改了 Containerfile | 重新构建镜像，再重建 | 还在 | 没了 |

- 不用 Quadlet：它每次启动都新建容器、停止时删掉，装的软件留不住。改用普通的 systemd 服务，启动和停止的是同一个容器。
- 重建以后，agent 用命令行登录过的账号也没了，要重新登录。
- 常用的软件想在重建后还在，就加进 Containerfile。

### 7.4 磁盘映像

- 在系统盘上建一个 20 GiB 的文件 `/var/lib/tga-sandbox.img`（预先占满），格式化成 ext4，开机时自动挂到 `/var/lib/tga-sandbox`（`/etc/fstab`）。
  - 格式化时加 `-E nodiscard`，挂载选项加 `X-fstrim.notrim`：不加的话，格式化和每周的 fstrim 会把没用到的部分还给系统盘，文件就不是"预先占满"了（原型里看到的）。
  - 格式化时加 `-m 0`：ext4 默认留 5% 只给服务器的 root 用，这里用不上。
  - 挂载选项加 `nofail`：映像挂不上时服务器照常开机，不进救援模式。
- 里面两个目录，都归 tga：
  - `storage/`：Podman 的存储（镜像、容器的可写层）。在 tga 的 `~/.config/containers/storage.conf` 里把存储位置指到这里。
  - `workspace/`：工作文件夹。再用一条绑定挂载把它挂到 `/home/tga/.tgagent/server/workspace`（也写进 `/etc/fstab`，同样带 `nofail`），所以工作文件夹的路径不变，备份脚本不用改。
  - 容器挂的是映像里的 `workspace/` 本身，不经过上面那条绑定挂载（第 4 步改的，原因见 13.1）。
- `/etc/fstab` 里这两行的最后一列写 0：映像是文件不是设备，写 2 时 systemd 每次开机都报一句"要求检查，但它不是设备"。
- 安装时，把服务器上现有的工作文件夹搬进去。
- 映像没挂上时不能把文件写到系统盘上，靠三处：
  - 容器要挂的路径在映像里，映像没挂上时这个路径不存在，`podman start` 自己就失败；
  - `user@<编号>.service` 用 `RequiresMountsFor=` 等这两处挂载（写在 `user-limits.conf` 里）：带 `nofail` 的挂载开机时不保证排在别的服务前面，加了以后顺序是确定的；挂不上时 tga 的用户级 systemd 不启动；
  - 容器的服务启动前检查 `/home/tga/.tgagent/server/workspace` 是挂载点（`AssertPathIsMountPoint=`），不是就不启动：免得容器照常写，备份从那个入口读到的却是空的。
- 映像挂不上时（WSL2 里把映像文件改名后重启试过）：系统照常开机，后端照常回复，工具的出错说明是"执行环境不可用：…mkdir /var/lib/tga-sandbox/storage: permission denied"（Podman 建不了它的存储目录；第 5 步加固以后末尾是 read-only file system）；把映像挂回来，再 `systemctl start user@<编号>`，容器跟着起来。写进部署说明 9.5。
- 写满时（原型里用 2 GiB 的映像试过）：
  - 容器里写文件报"磁盘已满"，系统盘、tga.db 和后端不受影响。
  - 工具还能用，可以让 agent 删文件；重建容器也能腾出它的可写层。
  - 例外：写到一个字节都不剩的时候，容器一旦停下就启动不了（Podman 启动容器要写几个小文件）。这时在服务器上以 root 删掉工作文件夹里的大文件，再启动容器服务。写进部署说明。

### 7.5 systemd 服务和资源上限

原型以后改成的做法（原来的首选不成立，见 8.1）：

- 从属用户编号：`usermod --add-subuids 1000000-1065535 --add-subgids 1000000-1065535 tga`。不用 100000 起的那一段：服务器上已有的普通账户占着它，以后新建的账户也从那里往后排。
- tga 的用户级 systemd：`loginctl enable-linger tga`。之后服务器一开机就启动 `user@<tga 的用户编号>.service`，它的运行目录是 `/run/user/<tga 的用户编号>`。tga 仍然不能登录、不能 sudo。
- 容器的服务 `deploy/sandbox/tga-sandbox.service` 是用户级服务，装在 `/etc/systemd/user/`（归 root，tga 改不了），只给 tga 启用。
  - 启动：`podman start --attach tga-sandbox`；停止：`podman stop tga-sandbox`。
  - 容器不管怎么退出的都重启（`Restart=always`）：原型里在容器里结束 1 号进程，几秒后容器自己回来了。
  - 启动前检查工作文件夹是挂载点（7.4）。
- 上限和网络限制 `deploy/sandbox/user-limits.conf` 是加在 `user@<tga 的用户编号>.service` 上的一份补充配置，装在 `/etc/systemd/system/user@<编号>.service.d/`。这个服务归 root 的 systemd 管，容器里的 root 和 tga 账户都改不了。
  - 内容：`MemoryMax=2G`、`MemorySwapMax=0`、`CPUQuota=150%`、`TasksMax=1024`，7.6 的网络限制，以及 7.4 的 `RequiresMountsFor=`。
  - 管得住的范围：tga 的用户级 systemd 名下的所有进程，包括容器、容器的网络进程（slirp4netns）、后端经 `podman exec` 起的守护进程和它起的命令。后端自己在 `tga.service` 里，不在这个范围。
  - 原型里实测：不停申请内存的进程到 2 GiB 时被内核结束，容器和别的进程不受影响；一次开 2000 个进程，停在 1024 个；8 个死循环一共用掉 147% 的 CPU。
  - tga 的用户级 systemd 自己占大约 10 MB 内存、几个进程，也算在这个上限里。
- `tga.service`（仍是系统服务）：
  - `ExecStart` 加上 `--sandbox tga-sandbox`。
  - 启动前把 `XDG_RUNTIME_DIR` 设成 `/run/user/<自己的用户编号>`：rootless Podman 靠它找到运行状态和用户级 systemd，而 systemd 不给系统服务设这个变量。用户编号每台机器不同，所以 `ExecStart` 用一层 `sh -c` 现算。
  - 不写它和容器谁先启动：系统服务没法排在某个用户级服务之后。后端第一次用到工具时才连容器，连不上就是"执行环境不可用"，下一次再连（6.5）。
- root 怎么操作容器的服务：`systemctl --user -M tga@ <命令> tga-sandbox`；直接用 Podman 时，先 `cd /`，再 `sudo -u tga XDG_RUNTIME_DIR=/run/user/$(id -u tga) podman …`（原型里都试过）。
- 日志：tga 是系统账户，它的用户级服务的日志进系统日志，root 用 `journalctl _UID=$(id -u tga) _SYSTEMD_USER_UNIT=tga-sandbox.service` 看。

### 7.6 网络

容器里发出的连接，到下面这些地址的一律挡住；其余放行：

| 类别 | IPv4 | IPv6 |
|---|---|---|
| 内网 | 10.0.0.0/8、172.16.0.0/12、192.168.0.0/16 | fc00::/7 |
| 运营商级 NAT 网段（阿里云的元数据服务 100.100.100.200 和内部服务在这里） | 100.64.0.0/10 | |
| 链路本地 | 169.254.0.0/16 | fe80::/10 |

- 做法：`user-limits.conf` 里的 `IPAddressDeny=`（上表的网段）和 `IPAddressAllow=10.0.2.3`。systemd 把规则挂在 `user@<编号>.service` 的 cgroup 上，名下所有进程收发的数据包都要过一遍，改了以后 `systemctl daemon-reload` 就生效，不用重启容器。
- 服务器本机：容器有自己的回环地址，和服务器的不相通；Podman 启动 slirp4netns 时带着 `--disable-host-loopback`，容器连不到服务器的 127.0.0.1:7420。
- 容器的域名解析走 slirp4netns 自带的转发（10.0.2.3），它在要挡的 10.0.0.0/8 里，所以单独放行这一个地址。slirp4netns 再把查询转给服务器自己的解析服务（127.0.0.53）。
- 不做域名白名单。
- 原型里实测（WSL2）：
  - 不加限制时，容器连得到宿主的内网地址上的服务，也连得到模拟的元数据服务（给宿主加了一个 100.100.100.200 的地址）。这说明只靠 slirp4netns 不够。
  - 加上限制后，这两个都连不上；外网（按域名、按 IP）和域名解析照常。
  - 服务器的回环地址（经 10.0.2.2）加不加限制都连不上。
- 限制只看连接的目标 IP。服务器上有一个系统层面的代理（虚拟网卡接管流量）。第 4 步在服务器的容器里实测（没有查看代理的配置）：
  - 域名解析给的是真实地址，不是代理的假地址，所以直接连内网地址、连解析到内网地址的域名，都被挡住。
  - 代理按域名转发：发给 1.1.1.1、`Host` 写 example.com 的请求，拿到的是 example.com 的页面。也就是说，代理会按请求里的域名另建连接，这个连接不经过容器的限制。
  - 用解析到元数据服务的域名（nip.io、sslip.io）走这条路，试了 80 端口、8080 端口和 TLS 的 SNI，都没连上（连接被代理直接关掉）。这只说明现在的规则下走不通，代理的规则变了可能就通。
  - 代理虚拟网卡的地址在 198.18.0.0/15 里，这一段不挡（和 web_fetch 一致，DECISIONS 2026-12-09"部署时的调整"）。容器经这个地址连得到服务器上监听所有地址的服务：sshd（22 端口，本来就对公网开放，只认密钥）和代理自己的两个端口（当 HTTP、SOCKS5 代理都试过，用不了）。后端只听 127.0.0.1，经这个地址连不上。
  - 这些写进已接受的风险（第 11 节和规格第 8 节）。

### 7.7 更新、查看和重建

写进 `deploy/README.md`：

- 更新代码：`git pull`、`npm ci --omit=dev` 以后，容器服务和后端都重启。`npm ci` 会换掉 `node_modules`，容器要重启才挂得上新的守护进程。容器重启不丢软件。
- 查看容器里的情况：以 tga 的身份、带着 7.5 的运行目录运行 `podman exec -it tga-sandbox bash`。
- 重建：停容器服务，删容器，运行 `create.sh`，启动服务。
- 映像写满、容器起不来时怎么清理（7.4）。
- 常用检查表里加：容器服务的状态、上限和网络限制、后端的启动信息里是"容器 tga-sandbox"、映像的使用量。

## 8. 第 1 步原型的结果

2026-12-09 在 WSL2 的 Ubuntu-24.04 里做（内核 6.18，systemd 255，cgroup v2；Podman 4.9.3、crun 1.14.1、slirp4netns 1.2.1，都来自 Ubuntu 的软件源）。建了一个和服务器一样的系统账户 tga（没有密码、不能登录）。原型的脚本放在临时目录，不进仓库。

### 8.1 和原计划不同的地方

原计划把容器做成一个以 tga 账户运行的系统服务，上限和网络限制写在这个服务上。原型里这条路走不通：

- 现象：容器在系统服务 A 里，后端在另一个系统服务 B 里。B 里的 `podman exec` 报错：往容器的 `cgroup.procs` 里写进程号时 `Permission denied`。
- 原因：Linux 把每个服务的进程放在各自的一个组里（cgroup）。`podman exec` 要把新进程放进容器所在的组，内核要求操作的人对两个组共同的上一级有写权限。两个系统服务共同的上一级归 root，tga 没有这个权限。
- 换成的做法（原计划里第 1、2 项的备选）：给 tga 开 linger，容器放在 tga 的用户级 systemd 里。这时 Podman 先请用户级 systemd 把 `podman exec` 自己挪到 tga 名下，再往容器里放进程，两边共同的上一级归 tga，就能成。这也是 Podman 手册里让 rootless 容器随开机启动的做法：`podman-generate-systemd(1)`（4.9.3 自带的手册，在 WSL2 里读的）写明，用户级 systemd 在这个账户最后一个会话结束时被结束，用 `loginctl enable-linger <用户名>` 让它开机启动并一直开着。
- 跟着变的：上限和网络限制不再写在容器的服务上，改成加在 `user@<tga 的用户编号>.service` 上（7.5、7.6）。这个服务仍归 root 的 systemd 管，"容器里的 root 改不了"这一点不变，而且把 `podman exec` 起的进程也一起管住了。

### 8.2 逐项结果

| # | 要确认的 | 结果 |
|---|---|---|
| 1 | 不能登录的系统账户能不能运行 rootless Podman | 能。分配从属用户编号以后，带上运行目录就能跑。最后用的是备选：linger 加用户级 systemd（8.1） |
| 2 | 后端所在的服务能不能对另一个服务里的容器 `podman exec` | 首选不成立，备选成立（8.1）。另一个系统服务里的 `podman exec` 能进去，起的进程落在容器的 cgroup 里 |
| 3 | 经 `podman exec` 启动的命令算不算在上限里 | 算。上限加在 `user@<编号>.service` 上，内存、进程数、CPU 都实测过（7.5）。没有用 Podman 自己的 `--memory` 等选项 |
| 4 | 四个工具经 `podman exec` 里的守护进程都正常 | 成立。用 pi-env 的客户端直接试了工具要用到的操作：建目录、读写文字、5 MB 二进制读写后逐字节一致（53 毫秒）、同时 20 条命令、超时和中止后整个进程树都结束、输出超长时的完整输出文件能用读文件接着读。第一次连接用了约 110 毫秒。第 3 步补上了工具本身的测试：假模型经后端调用读、写、编辑、bash 和 web_fetch，都在容器里执行，结果正常（`sandbox.test.ts`） |
| 5 | 隔离 | 成立。容器里没有 `/home/tga`；`/proc` 里只有容器自己的进程；`date` 和时区与宿主一致 |
| 6 | 保留 | 成立。apt 和 pip 装的软件、`/root`、`/tmp` 里的文件：重启容器、重启用户级 systemd、重启整个系统以后都在，重建以后没了；`/workspace` 一直在。容器里建的文件在宿主上归 tga |
| 7 | 后端被强行结束后，守护进程和它起的命令都结束 | 成立（6.6） |
| 8 | 网络 | 成立（7.6）。另外发现：WSL2 里宿主的解析服务在 10.255.255.254，要在测试环境里多放行这一个地址；服务器上是 127.0.0.53，不用 |
| 9 | 磁盘映像 | 成立，有一个例外。回环挂载加绑定挂载可用，写进 `/etc/fstab` 以后重启自动挂上；写满时系统盘不受影响，`podman exec`、重启容器、重建容器都还能用。例外是写到一个字节都不剩时容器停下就起不来，处理办法见 7.4，不把 Podman 的状态库挪回系统盘（挪了也不够，启动容器还要往存储里写别的文件） |
| 10 | 容器不可用时 pi-env 给出的出错说明 | 用备选。原样的说明看不出是执行环境的问题，例如容器停着时是 `pi-env exited with code 255 before it was ready` 加 Podman 的 `Error: can only create exec sessions on running containers: container state improper`。改写成"执行环境不可用：<原因>"（6.5） |
| 11 | pi-env 交出的诊断输出里有没有文件内容、命令输出 | 没有。平时是空的；容器不可用时是 Podman 的报错。每行截到 200 个字符记进后端日志（6.5） |
| 12 | 加分项：让容器里的 root 对应一个读不了 tga 文件的用户编号 | 做得到（`--uidmap 0:1:65536 --gidmap 0:1:65536`），不采用，用默认的映射。代价有三样：镜像要多存一份改过归属的副本（原型里 459 MB 变成 837 MB）；容器里建的文件在宿主上归从属用户，权限是 600 的文件 tga 读不了，以 tga 身份打包的备份脚本会失败；测试建的文件测试进程删不掉。开发者的取向是够用、省事（DECISIONS 2026-12-09），逃出容器后是 tga 账户这一条已经在已接受的风险里 |
| 13 | Windows 上的本机模式 | 成立（第 2 步）。现有的工具测试经 pi-env 的 Windows 守护进程全部通过，Windows 上不用保留 `NodeExecutionEnv` |

原型里另外确认的：

- 守护进程被结束以后，下一次操作自动重新启动，用了约 80 毫秒。
- 工作文件夹不存在时执行命令，守护进程报 `Working directory does not exist`，所以执行命令前要先建好（6.1）。
- 容器不可用的几种情况各是什么报错：容器停着、没有这个容器、没装 Podman、tga 的用户级 systemd 没在运行、容器里没有守护进程。
- 重启以后（WSL2 里把整个系统停掉再启动）：映像和绑定挂载、tga 的用户级 systemd、容器、上限和网络限制都自己恢复。
- 绑定挂载没挂上时，容器的服务启动失败，状态里写着 `AssertPathIsMountPoint=… was not met`。

AppArmor 在 WSL2 里测不出来（内核没开）。服务器上已确认有 Podman 的配置文件；实际能不能跑，第 4 步在服务器上装好后第一件事就验证。

## 9. tga.service 的加固

放在第 5 步。先用 `systemd-analyze security tga` 看现状，再逐项加，每加一项都验证后端的功能和 `podman exec` 正常，妨碍的去掉并记下原因。

- 打算加的：`NoNewPrivileges`、`ProtectSystem=strict`（只放开数据目录、Podman 的运行目录和存储）、`PrivateTmp`、`PrivateDevices`、`ProtectKernelTunables`、`ProtectKernelModules`、`ProtectKernelLogs`、`ProtectControlGroups`、`ProtectClock`、`ProtectHostname`、`RestrictSUIDSGID`、`RestrictRealtime`、`LockPersonality`、`SystemCallArchitectures=native`、空的 `CapabilityBoundingSet`。
- 不加的：`RestrictNamespaces`（`podman exec` 要进入容器的命名空间）、`MemoryDenyWriteExecute`（Node 的即时编译要用可写可执行的内存）。
- 原型以后知道要留意的：`podman exec` 要用 `/run/user/<编号>`（运行状态和用户级 systemd 的总线）、往映像上的存储里写、往容器的 cgroup 里放进程。`ProtectControlGroups`、`NoNewPrivileges`（Podman 要用带特权位的 `newuidmap`）这几项很可能妨碍它，逐项试。
- 另外调整内存不足时的先后：后端最后被结束，容器先被结束（`OOMScoreAdjust`）。

加固防的是后端自己出问题的情况，是多一层保险；工具已经在容器里，不靠它隔离。

### 9.1 第 5 步的结果

2026-12-09。先在 WSL2 里逐项试，再装到服务器上。

试的办法：每个选项单独加上，重启后端，让它经容器执行一段检查脚本，看三件事：后端起不起得来；工具（`podman exec`）能不能用；容器里的行为和不加时比有没有变。检查脚本打印进程的 `NoNewPrivs`、系统调用过滤规则的条数、权能上限和 `oom_score_adj`，再试设 suid 和 sgid 位、`linux32`、跑一个 32 位程序、新建用户命名空间、普通用户 sudo、root 换成别的用户。

原来担心的没有发生：没有一项妨碍 `podman exec`，包括 `ProtectControlGroups` 和 `NoNewPrivileges`。原因是 rootless Podman 的每条命令一开始就进入它已有的那套命名空间（由一个常驻的小进程留着，Podman 叫它暂停进程），之后的读写都在那里面，后端这边的只读文件系统、私有 `/tmp` 管不到它；往容器的 cgroup 里放进程是 tga 的用户级 systemd 和 crun 做的。

原来没想到的：后端经 `podman exec` 起的进程是后端的子孙进程，`NoNewPrivileges`、系统调用过滤和 `oom_score_adj` 会被容器里的命令继承。所以取舍的标准改成"会不会连带改变容器里的行为"。

| 选项 | 后端和工具 | 容器里的变化 | 结论 |
|---|---|---|---|
| `NoNewPrivileges` | 正常 | 普通用户用不了 sudo；root 不受影响 | 加。对后端最有用的一项，容器里的代价小 |
| `ProtectSystem=strict` 加 `ReadWritePaths` | 正常 | 没有 | 加。可写的只有数据目录 |
| `PrivateTmp`、`ProtectControlGroups` | 正常 | 没有 | 加 |
| `PrivateDevices`、`ProtectKernelTunables`、`ProtectKernelModules`、`ProtectKernelLogs`、`ProtectClock`、`ProtectHostname`、`RestrictRealtime` | 正常 | 多了几条继承来的过滤规则，拦的都是容器里本来就做不了的事，试过的行为都没变 | 加 |
| 空的 `CapabilityBoundingSet` | 正常 | 没有：容器里的权能上限不变 | 加 |
| `RestrictSUIDSGID` | 正常 | 设不了 suid、sgid 位 | 不加：带这种文件的软件包装不上 |
| `LockPersonality` | 正常 | `linux32` 报 Operation not permitted | 不加 |
| `SystemCallArchitectures=native` | 正常 | 32 位程序被内核结束（Bad system call） | 不加 |
| `OOMScoreAdjust=-500` | 正常 | 容器里的命令也成了 -500 | 不加：和想要的正相反。不调时后端是 0，容器的 1 号进程是 200，容器里的命令是 0；容器有 2 GiB 的内存上限，轮不到靠它排先后 |

加了的 12 项合在一起：

- `systemd-analyze security tga`：9.2（UNSAFE）降到 4.7（OK），WSL2 和服务器一样。
- 后端进程：`NoNewPrivs` 是 1，权能上限是空的，根文件系统只读，数据目录可写，`/tmp` 是自己的。写 TGA.md（`edit_tga_md`）正常（WSL2 里试的；服务器上没有动开发者的 TGA.md，同一个目录里的 tga.db 一直在写）。
- 容器里：和加固前逐项比，只有"普通用户 sudo"从行变成不行；装带 suid 位的软件包（重装 passwd）、`linux32`、32 位程序、新建用户命名空间都照常。
- 后端建不了 Podman 的命名空间了（`newuidmap` 带特权位），只能进已有的。实测了三种情况：
  - 暂停进程不在、容器也停着：后端调用 Podman 出错，没有留下新的进程；随后启动容器的服务，工具恢复。不加固时这种情况下后端会自己建一套，没有害处，但不如现在干净。
  - 暂停进程在、容器停着：出错说明是"can only create exec sessions on running containers"，和加固前一样。
  - 容器运行着、单把暂停进程结束掉：后端新起的 `podman exec` 进不去，出错说明是 `newuidmap` 那一句；重启容器的服务后恢复。可见 Podman 是靠暂停进程进去的，不是从容器那边进。正常情况下暂停进程不会自己退出。
- 表现上的变化：开机后暂停进程是容器的服务建的，和它在同一个 cgroup 里，服务一停它也被结束。所以加固以后，容器的服务停着时出错说明多半是 `newuidmap` 那一句。部署说明 9.6 列了各种出错说明对应的情况和处理办法。

服务器上加固以后重新试过的（第 14 节第 10 条）：隔离（看不到数据目录的文件，read 报找不到）；写、编辑、读、bash；web_search 和 web_fetch；容器里耗内存时后端照常回复（峰值 2048 MB）；重启容器后装的软件还在；停掉容器时出错、启动后恢复；回答进行中强行结束后端，2 秒后容器里它起的命令没了，后端自己重启；AppArmor 没有拒绝记录。服务器只重启过第 4 步那一次，加固以后的开机先后是这样验证的：停掉后端和 tga 的用户级 systemd（运行目录随之消失），先启动后端，这时工具出错；再启动 tga 的用户级 systemd，容器跟着起来，没有重启过的后端看得到后来挂上的运行目录，工具恢复。WSL2 里加固以后真的重启过一次，结果相同。

## 10. 备份和恢复

- 备份的内容和脚本不变：工作文件夹的路径没变。不备份容器的可写层，装的软件不进备份。
- 恢复的步骤要改：工作文件夹成了挂载点，不能再整个改名。新的步骤写进 `deploy/README.md`：停两个服务，卸下绑定挂载，把映像里的 `workspace/` 和数据目录各自改名留着，解开备份，把备份里的工作文件夹搬进映像，重新挂上，改好归属，启动。
- 新步骤在 WSL2 里照着走一遍。

## 11. 边界与已接受的风险

| 项 | 说明 |
|---|---|
| 共用内核 | 容器和服务器共用内核，内核或 Podman 有漏洞时可能逃出容器。逃出来是 tga 账户，读得到数据目录（没有另做用户编号映射，8.2 第 12 项）。开发者接受；以后需要时把执行环境搬到另一台机器 |
| 容器里是 root | agent 能改容器里的一切，能用到的内核功能比普通用户多。开发者定 |
| 对话之间不隔离 | 所有对话共用一个容器，一个对话能读写别的对话的工作文件夹，只有系统提示里的一句软约束 |
| 往外发数据 | 容器能上外网，模型看得到的内容（对话、工作文件）能被它发出去。留给 B-3 |
| 弄坏工作文件夹 | agent 能删掉、改坏 `/workspace` 里的文件，靠每周的备份找回 |
| 装的软件 | 重建容器后没了；不进备份 |
| 容器不可用 | 四个工具都出错，直到容器恢复；没有提醒，开发者从工具的出错说明里看到 |
| 磁盘映像固定 20 GiB | 从系统盘划走，用不完也占着；要扩大得手工操作 |
| 映像写到一点不剩 | 这时容器一旦停下（重启服务器、更新代码）就启动不了，要开发者 SSH 上去删文件（7.4）。没写到这个程度时，agent 自己能删 |
| tga 的用户级 systemd | 服务器上多一个常驻的 `systemd --user`（约 10 MB）。它停了，容器也停，工具不可用；它由 root 的 systemd 守着，开机自启 |
| 网络限制只看 IP | 只挡直接连到那些网段的连接。服务器上的代理按域名转发，解析到内网地址的域名挡不挡得住要看代理的规则；部署时试过的几种写法都没连上（7.6） |
| 代理网卡的地址 | 198.18.0.0/15 不挡。服务器上代理的虚拟网卡在这一段，容器经它连得到服务器上监听所有地址的服务，现在是 sshd 和代理自己的两个端口（7.6） |
| 容器里没有 ping | 发不了 ICMP，查网络用 curl（7.2） |
| 容器里的普通用户用不了 sudo | `tga.service` 的 `NoNewPrivileges` 被容器里经后端执行的命令继承（9.1）。root 不受影响 |
| 内存 | 容器最多 2 GiB，系统和后端剩约 1.4 GiB，没有交换分区。B-4 加浏览器时再评估 |
| 本机模式不隔离 | 开发者的电脑上、不带 `--sandbox` 时，工具以运行后端的账户执行，和阶段 A 一样 |
| 忘了带 `--sandbox` | 服务器上的服务文件漏了这个选项时，工具不隔离；启动信息和常用检查表里看得出来 |
| 系统提示更新 | 服务器换成容器模式后，每个对话下一次请求写一条 `pi.system`；用不支持中途系统消息的模型时，缓存失效一次 |
| 更新要重启容器 | 更新代码后容器也要重启，agent 在里面运行的进程会被结束 |
| 境外网络 | 容器访问境外网站，靠开发者在服务器上配的系统层面的网络；第 4 步在服务器上验证 |

## 12. 测试方法

沿用 ARCHITECTURE 第 5 节的做法，另外：

- 现有的工具、系统提示、网页全文的测试不带 `--sandbox`，走本机模式，在 Windows、WSL2、GitHub Actions 上都跑，断言不变。只有一条随 6.1 改了：原来"不调用工具的请求也会建工作文件夹"，现在不建（第一次写文件或执行命令时才建）。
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
- 容器不可用时后端的处理和系统无关，所以另有一条在哪个系统上都跑：后端用一个不存在的容器名启动（没有 Podman 的系统上是 podman 启动不了），四个工具出错并说明原因，web_fetch 说明全文没能保存，web_search 和 `edit_tga_md` 照常，回答照常结束。
- 不做自动测试、在 WSL2 和服务器上手工或用脚本验证的：systemd 服务、资源上限、网络限制、磁盘映像、加固、恢复步骤。验证方法写进 ARCHITECTURE 的部署一节。
- 收尾时对这一阶段的产品代码做一次改错检查。

## 13. 分步计划

每一步完成后都按 AGENTS.md 的收工规则自查，并在本地提交。推送、在服务器上执行命令：开发者 2026-12-09 开始实施时说明这一阶段由我一直做完、他不干预，所以 B-2 范围内的推送和服务器操作不再逐次询问，做完在总结里交代；涉及密钥的仍不碰。

| 步 | 内容 | 验证 | 这一步完成的标准 |
|---|---|---|---|
| 1（已完成） | 原型：在 WSL2 里装 Podman，逐项确认第 8 节；把结论回填本文 | 第 8 节每项的实测结果 | 每项有结论；本文更新。和首选不同的三处（8.1、8.2 第 10、12 项）用的是事先写好的备选，按开发者"没必要讨论的自己定"的说明没有再问，记进 DECISIONS |
| 2（已完成） | 后端改用 pi-env（本机模式）：加依赖，重写执行环境，片段改从执行环境取，关闭时断开连接 | 第 14 节第 1、2 条 | Windows、WSL2、GitHub Actions 上测试都通过；工具的行为和现在一样（工作文件夹什么时候建除外，见第 12 节）。另外实测到：后端被强行结束时，本机模式下正在执行的命令也被结束（Windows、Linux） |
| 3（已完成） | 容器模式：`--sandbox`，容器里的路径和新的系统提示，Containerfile，`create.sh`，容器模式的测试，CI 里构建镜像 | 第 14 节第 3、4 条 | WSL2 和 GitHub Actions 上容器模式的测试通过 |
| 4（已完成） | 部署：`tga-sandbox.service`、`user-limits.conf`、磁盘映像、`deploy/README.md`；先在 WSL2 里照着装一遍（包括恢复步骤），再在服务器上装 | 第 14 节第 5 至 9 条 | 服务器上工具在容器里执行，完成标准里服务器上的各条都符合。结果见 13.1 |
| 5（已完成） | 加固：`tga.service` 的加固选项和内存不足时的先后 | 第 14 节第 10 条 | 服务器上加固以后功能都正常。结果见 9.1：加了 12 项，3 项和内存不足时的先后没加 |
| 6（已完成） | 收尾：规格、架构说明、STATUS；改错检查；本文和 `phase-b-2.html` 移到 `docs/phases/done/` | 第 14 节全部 | 第 14 节全部满足。改错检查的结果见 13.2 |

### 13.1 第 4 步的结果

2026-12-09。先在 WSL2 里照部署说明装，再经 SSH 装到服务器上。

和原来写的不同的三处：

- 容器挂的是磁盘映像里的 `/var/lib/tga-sandbox/workspace`，不是数据目录里的那个挂载点。
  - 起因：WSL2 里照说明做恢复演练，恢复后容器里的 `/workspace` 是空的。
  - 原因：rootless Podman 一直留着它第一次运行时的那个挂载命名空间。WSL2 里根目录的挂载传播方式是 private，之后在宿主上重新挂的绑定挂载，那个命名空间里看不到，容器挂到的是挂载点底下那个空目录，等于写在系统盘上。容器服务的挂载点检查在宿主这边看是满足的，拦不住。
  - 服务器上根目录是 shared，不会这样。但这种失败方式是悄悄写到系统盘，正是磁盘映像要防的，所以改成直接挂映像里的路径：映像没挂上时路径不存在，容器启动失败。
- `user@<编号>.service` 加了 `RequiresMountsFor=`（7.4）。
- 从属用户编号用 1000000 起的一段（7.5）。

WSL2 里照部署说明走过的（都按说明里的命令原样执行）：

| 说明的章节 | 结果 |
|---|---|
| 第 2 节第 3 至 5、7 步，9.1 全部 | 装成。镜像构建 105 秒、459 MB。后端的启动信息是"执行环境：容器 tga-sandbox" |
| 第 3 节更新 | `npm ci` 以后容器里的 `/opt/pi-env` 变空，已经连着的守护进程还能用；重启容器和后端以后正常，装过的软件和文件都在 |
| 第 6 节常用检查 | 和容器有关的各行都对得上 |
| 8.2 恢复 | 改成直接挂映像里的路径以后通过：恢复后容器里是备份时的文件，备份之后新建的对话和文件没有了 |
| 9.3 重建 | apt、pip 装的软件和 `/root`、`/tmp` 里的文件没有了，工作文件夹还在；后端不用重启 |
| 9.4 映像写满 | 写满时系统盘和后端不受影响，工具还能用；写到一个字节不剩时重启容器失败，出错说明是 `database or disk is full`，以 root 删掉大文件后容器自己起来 |
| 9.5 映像没挂上 | 见 7.4 |
| 重启（`wsl --terminate` 再启动） | 两处挂载、tga 的用户级 systemd、容器、后端、上限和网络限制都自己恢复 |

验证时让后端服务经容器执行工具的办法：把 `tga.service` 的 `ExecStart` 临时换成用假模型启动后端的脚本，再用一个小的 WebSocket 客户端发消息（ARCHITECTURE 第 2 节"部署"）。

服务器上（第 14 节第 5 至 9 条）。镜像构建 350 秒。AppArmor 开着，rootless Podman 直接能跑，内核日志里没有拒绝记录。需要模型动手的几条，用脚本连上服务器的后端，在专门的测试对话（269 号）里让模型（deepseek-flash）执行指定的命令。

| 条 | 结果 |
|---|---|
| 5 隔离 | 模型用 bash 检查 models.json、tga.db、令牌、TGA.md、`/opt/tgagent`、`/home/tga`，都看不到；用 read 读 models.json 和 tga.db，都是"找不到文件"；`ps` 里只有容器自己的进程，`/proc` 里一共 7 个进程 |
| 6 网络 | 容器里：百度、GitHub、Google、PyPI 都通，`apt-get update`、`pip install` 成功。连不上的：100.100.100.200（服务器自己连得上）、解析到它的域名、服务器的内网地址（22 和 7420 端口）、经 10.0.2.2 的服务器回环、容器自己的 127.0.0.1:7420、169.254.169.254。代理的情况见 7.6 |
| 7 正常工作 | 写、编辑、读、bash 正常，当前目录是 `/workspace/269`；web_fetch 读中文维基的"Linux"条目，结果被截断，模型照提示用 read 从全文文件的第 216 行接着读；`date` 和消息的时间标记一致 |
| 8 保留和重建 | apt 装的 cowsay、pip 装的模块、`/root` 和 `/tmp` 里的文件：重启容器后都在，重建后都没有；工作文件夹里的文件一直在。服务器重启一次，49 秒时后端、tga 的用户级 systemd、容器都已经起来（挂载在第 8 秒，后端第 15 秒，用户级 systemd 第 18 秒），代理也在，工具照常 |
| 9 上限和故障 | 内存：峰值停在 2048 MB，耗内存的进程每次都被内核结束，后端 1 到 2 秒回复。进程：停在 1024 个，这时新的命令执行不了，进程退掉以后恢复。CPU：用到 148%。磁盘：写满时系统盘还是 50%，后端照常回复，模型自己删掉大文件后恢复。以上期间后端的进程没有换过。停掉容器的服务：bash 的出错说明是"执行环境不可用：Error: can only create exec sessions on running containers: container state improper"，web_search 照常，启动后下一条命令成功。回答进行中强行结束后端：容器里它起的 `sleep 45` 和守护进程都没了，后端 5 秒后自己重启 |

服务器上和说明不同的只有一步：原来的工作文件夹里有三个对话的文件，挂映像之前先复制进映像（逐个文件核对一致），原处清空后当挂载点。

### 13.2 第 6 步：改错检查

2026-12-09。把这一阶段的产品代码一处一处故意改错，每改一处跑相关的测试，看测试能不能发现。范围是 `execution-env.ts` 全部、`extension.ts` 里片段 `environment` 的部分、`serve.ts` 和 `serve-command.ts` 里和执行环境有关的部分，一共 32 处；其中 7 处只有 Linux 上容器模式的测试才查得出来。

- 第一遍（Windows，25 处）：22 处被发现，3 处没有。
  - 不是连接类的出错（比如找不到文件）也被改写成"执行环境不可用"：没有测试看普通出错的说明。补了一条：读一个不存在的文件，出错说明是找不到文件。
  - 日志里的诊断输出不加"执行环境："、不去控制字符：这个函数没有直接的测试（前一处 Linux 上容器模式的测试查得出来，后一处哪里都查不出来）。把它导出，补了一条直接测的：带颜色序列、响铃和超长的行。
- 梳理要改哪些地方时另外发现一处，改了产品代码：启动信息里"执行环境"那一行原来按命令行参数写，参数没传到后端时，后端在本机模式下运行，这一行却照样写着容器名，而部署说明正是靠这一行检查有没有漏掉 `--sandbox`。改成按后端实际收到的容器名写。
- 补完以后重跑：Windows 上 25 处、WSL2 上 32 处，全部被发现。

没有纳入的：`deploy/` 下的脚本和服务文件。它们没有自动测试，靠在 WSL2 和服务器上照部署说明实际验证（13.1、9.1）。

## 14. 完成标准

自动测试：

1. 本机模式：现有的工具、系统提示、网页工具的测试全部通过，断言不变（工作文件夹什么时候建的那一条除外，见第 12 节）；环境变量过滤照旧。
2. 连接：守护进程被结束后，下一次调用自动恢复；后端关闭后守护进程不在了。
3. 容器模式（Linux）：读不到数据目录里的文件，看不到后端进程；文件落在挂载的工作文件夹里；系统提示是新的文字；网页全文能接着读；容器停掉时工具出错、回答照常、web_search 照常，容器恢复后自动连上。
4. 命令行：`--sandbox` 的各种情况；启动信息写明执行环境。

手动验证（服务器上。原定开发者和我一起做；开发者说明不干预以后，由我经 SSH 和脚本做，需要在对话里让模型动手的几条，用脚本连上服务器的后端、在一个专门的测试对话里做）：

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
