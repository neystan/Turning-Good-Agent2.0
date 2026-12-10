# 阶段 B-4：浏览器（不登录）

状态：已完成（2026-12-10），已归档。本文只作历史记录，不作为开发依据：当前行为以 [SPEC.md](../../SPEC.md) 为准，代码怎么组织以 [ARCHITECTURE.md](../../ARCHITECTURE.md) 为准，服务器上怎么装、怎么操作以 [deploy/README.md](../../../deploy/README.md) 为准。讨论和决定见 DECISIONS 2026-12-10"浏览器（B-4）：容器里装 agent-browser，不做登录，确认推后"，调研见 [research/agent-browser.md](../../research/agent-browser.md)。

## 1. 目标

做完后：

- 服务器上，agent 的电脑（容器）里有一个浏览器。agent 用 bash 调用 agent-browser：打开网页、取页面上可操作元素的清单（每个元素一个编号）、点击、输入、翻页、读正文、截图。
- 补上 web_fetch 做不到的两类网页：要运行脚本才显示内容的；要在网页上点、填才拿得到结果的。
- 每个对话用自己的浏览器，互不干扰。
- 只认文字的国内模型（比如 deepseek）也能用：agent-browser 给模型的是文字清单，不用看图。
- 后端代码只多一个环境变量和系统提示里的一句话。

## 2. 范围

| 包含 | 不包含（去向） |
|---|---|
| 镜像里装 agent-browser 0.45.0、它下载的 Chrome 和系统库 | 登录网站、保存登录状态、远程查看浏览器的窗口：以后真要用开发者的账号时再定 |
| 每个对话一个浏览器：执行环境给每条命令加 `AGENT_BROWSER_SESSION` | 对外操作的确认（原 B-3）：不登录就不会以开发者的名义做事，推后到做登录或接对外的接口时 |
| 容器模式的系统提示加一句"浏览器" | 把浏览器做成 TGA 的工具、接 MCP、skill（B-9） |
| 部署：服务器上重建镜像和容器，实测 | 更新 agent-browser 和浏览器：不更新 |
| | 本机模式的浏览器：开发者的电脑上不装，系统提示不提 |
| | 原 B-3 顺带的几项（全仓审阅第 13、14、17 项，双向文字控制符）：随确认机制推后 |

## 3. 依据

- DECISIONS.md：
  - 2026-12-09"执行环境隔离（B-2）"：容器是 agent 自己的电脑，agent 是 root；内存 2 GiB、CPU 1.5 核、进程 1024；容器能上外网；给浏览器留好位置。
  - 2026-12-10"敏感操作确认只管对外、收不回来的操作，并入 B-4"：确认的范围。
  - 2026-12-10"浏览器（B-4）……"：这一阶段讨论定下的决定。
- 调研：[research/agent-browser.md](../../research/agent-browser.md)。
- 2026-12-10 在 WSL2 里试用：用和服务器同一个 tga-sandbox 镜像另起一个临时容器，加上和服务器一样的上限，在里面以 root 安装、运行，试完删掉。
  - 安装：`npm install -g agent-browser` 约 10 秒、67 MB；`agent-browser install --with-deps` 约 4 分钟，apt 装 GTK、mesa 等系统库和 Noto 中文字体，再从 storage.googleapis.com 下载 Chrome for Testing 160.0.8195.19（206 MB，解开 424 MB）。合计约 1 GB。
  - npm 提示 agent-browser 要 Node 22 以上；容器里是 Ubuntu 的 Node 18，安装和各条命令都正常：npm 装的只是启动脚本，干活的是 Rust 写的原生程序。
  - 速度：第一次打开网页（启动后台进程和浏览器）约 6 秒，之后多数命令 0.5 到 0.7 秒（含 `podman exec` 本身的开销）。
  - 内存：只开 example.com 约 320 MiB；新浪新闻、京东、B 站、GitHub 依次开着约 1 GiB；只开百度首页刚打开时冲到约 1.6 GiB，十几秒后约 1 GiB；`agent-browser close` 以后全部释放。几个重网页开着不关，几分钟里涨到 2 GiB 的上限，内核结束了一个网页的进程，那个页面卡住，agent-browser 换成空白页；浏览器和容器没倒。开着的网页放着不动也占 CPU，5 个标签页约 0.3 核。
  - 线程：一个浏览器约 200 个，5 个标签页时 300 多个，都算在容器的进程数上限里。
  - 功能：打开、取清单、输入、回车、点击、滚动、等待、多标签页、截图、读正文都正常，中文显示正常；在必应上搜索并翻到第 2 页成功。百度一搜就跳到验证码页，知乎的页面用 `read` 返回 403。
  - 清单长度：京东首页约 5,300 个字符，B 站约 3,800，新浪新闻首页约 48,000（72 KB），超过 bash 输出 50 KB 的上限。
  - 以 root 运行时，它启动的浏览器带 `--no-sandbox`；每次启动用 `/tmp` 下的临时配置文件夹。
  - `agent-browser --help` 开头写着给 AI agent 的入口：先运行 `agent-browser skills get core` 读手册（约 18 KB，和程序版本一致）。npm 包里另有一份给 Claude Code 等 agent 装的 skill（`skills/agent-browser/SKILL.md`），它自称"discovery stub"，正文只指向 `skills get core`。手册提醒：不指定会话名时，同一台机器上的所有 agent 共用一个浏览器。

## 4. 改动的文件

| 文件 | 改动 |
|---|---|
| `deploy/sandbox/Containerfile` | 装 agent-browser 0.45.0，再用它装 Chrome 和系统库 |
| `src/server/execution-env.ts` | 执行命令时加上 `AGENT_BROWSER_SESSION=tga-<对话编号>`，两种模式都加 |
| `src/server/extension.ts` | 容器模式的片段 `environment` 加"浏览器"一句 |
| `test/system-prompt.test.ts`、`execution-env.test.ts`、`sandbox.test.ts` | 见第 7 节 |
| `.github/workflows/ci.yml` | 构建镜像变慢，超时不够时调大 |
| `deploy/README.md` | 镜像里有浏览器、构建要多久；这次更新要重建容器 |
| `docs/SPEC.md`（3.10、3.11、第 8 节、9.1）、`ARCHITECTURE.md`、`STATUS.md` | 随每一步更新；第 8 节里说"B-4 做确认"的几行改成推后 |

## 5. 怎么工作

```
模型 ──(bash 工具)──→ agent-browser 命令：每次新起一个小程序，转交给后台进程，拿到结果就退出
                        ↓
                      后台进程：第一次用时自动启动，一直开着；记着开了哪些页面、编号对应哪个元素
                        ↓ 遥控接口（CDP）
                      Chrome：没有界面，一直开着；访问网站、运行网页里的脚本
```

都在容器里。每个对话的命令带着自己的会话名（6.2），所以各有一套后台进程和 Chrome。

agent 的一次典型用法（试用时在必应上走过）：

1. 对话里第一次用时，运行 `agent-browser skills get core` 读手册。
2. `agent-browser open https://cn.bing.com`：打开网页，输出标题和网址。
3. `agent-browser snapshot -i`：输出清单，比如 `searchbox "Enter your search term" [ref=e43]`。
4. `agent-browser fill @e43 机械键盘推荐`，`agent-browser press Enter`。
5. 页面跳转以后旧编号作废，再 `snapshot -i`，看到各条结果和新编号。
6. `agent-browser click @e84` 进第一条结果，`agent-browser read` 读正文；内容后加载时先 `wait --text …`。
7. 用完 `agent-browser close`，浏览器退出，内存释放。

每条命令的输出就是 bash 的结果，模型看了再决定下一步。CLI 上每一步显示成一行 `▸ bash  agent-browser …`。

## 6. 具体做法

### 6.1 镜像

Containerfile 在现有的 apt 安装之后加一层：

```
RUN npm install -g agent-browser@0.45.0 \
 && agent-browser install --with-deps \
 && rm -rf /var/lib/apt/lists/*
ENV AGENT_BROWSER_NO_VERSION_CHECK=1 \
    AGENT_BROWSER_IDLE_TIMEOUT_MS=600000
```

- 版本固定 0.45.0，不更新。Chrome 不跟着它固定：`agent-browser install` 下载构建那一刻最新的稳定版（第 1 步核实，试用时是 160.0.8195.19），所以重建镜像时会下到新一些的 Chrome，不专门处理。
- `AGENT_BROWSER_NO_VERSION_CHECK=1`：关掉"Chrome 是否过时"的检查。它每次启动时读 Google 的 Chrome 发布博客，Chrome 落后于最新稳定版时，每条命令的结果都带一句"浏览器过时、有已修复的漏洞"，手册让 agent 告诉用户去更新。我们定了不更新，这句话只会每次重复。
- `AGENT_BROWSER_IDLE_TIMEOUT_MS=600000`：后台进程闲置 10 分钟就退出，它启动的 Chrome 一起退出（默认 1 小时）。每个对话一个浏览器，忘了关的少占内存；隔了 10 分钟再用时重新打开，多约 6 秒，之前开着的页面没了，反正不登录，没有要保留的。
- 两个变量放在安装那一层后面：构建时安装这一层能用上缓存。容器里经 `podman exec` 执行的命令都带着镜像里设的变量。
- 不另装 Node 22：试用时 Node 18 一切正常。
- 不另加浏览器参数：以 root 运行时它自己加 `--no-sandbox`，用临时配置文件夹。
- 镜像从 459 MB 变成约 1.4 GB，放在 20 GiB 的磁盘映像里。
- 服务器上 Chrome 从 storage.googleapis.com 下载，走服务器上配好的系统层面的网络，和容器里的 apt、pip 一样。

### 6.2 每个对话一个浏览器

- `WorkspaceEnv.exec` 给每条命令加环境变量 `AGENT_BROWSER_SESSION=tga-<对话编号>`。agent-browser 用它当会话名，不同的会话是不同的后台进程和浏览器。
- 由执行环境加，不靠模型每次记得写 `--session`：pi 的 bash 每次调用都是一个新的 shell，模型 `export` 的变量到下一条命令就没了（agent-browser 的手册也这样提醒）。
- 两种模式都加：只改一处，Windows 上也能测；本机没装 agent-browser，这个变量不起作用。
  - 容器模式：叠加在容器自己的环境变量上（pi-env 默认继承守护进程的环境，再叠加调用方给的，见 pi-env 的 `docs/semantics.md`）。
  - 本机模式：叠加在过滤后的那份副本上。
- bash 工具调用时自己传了同名的变量，或者模型在命令里写了 `--session`，以它们为准（第 1 步核实过 `--session`）。
- 系统提示写明会话已经分好（6.3）。第 3 步实测时还没有这一句，模型照手册的建议自己生成了会话名（9.2），开发者 2026-12-10 决定加上。
- 浏览器不关时，闲置 10 分钟自己退出（6.1）。

### 6.3 系统提示

容器模式的片段 `environment`，在"工作文件夹"那一句之后加一句：

```
浏览器：这台电脑装了 agent-browser，经 bash 使用。每个对话有自己的浏览器，每条命令都已经带着这个对话的会话名（环境变量 AGENT_BROWSER_SESSION），不用自己生成会话名，也不用加 --session。web_fetch 读不到的网页（比如要运行脚本才显示内容的），或者要在网页上点击、填写时，才用它。第一次用之前先运行 agent-browser skills get core 读使用手册；用完运行 agent-browser close，这台电脑的内存有限。现在不支持登录网站：遇到要登录的，告诉用户，不要在对话里向用户要密码。
```

- 本机模式的文字不变。
- 改了以后，每个对话下一次请求写一条 `pi.system`；用不支持对话中途系统消息的模型时，缓存失效一次。

## 7. 测试方法

沿用 ARCHITECTURE 第 5 节的做法，另外：

- `system-prompt.test.ts`：容器模式的全文，含新的一句；本机模式的全文不变。
- `execution-env.test.ts`（本机模式，各平台都跑）：bash 里 `echo $AGENT_BROWSER_SESSION` 得到 `tga-<编号>`，两个对话不同；调用方自己传的同名变量优先。
- `sandbox.test.ts`（Linux，容器模式；CI 的镜像里也有浏览器）：两个对话各用 agent-browser 打开一个 `data:` 网址（标题不同，不联网），再分别取标题，各是各的；各自 `close` 以后容器里没有 chrome 进程。
- 不做自动测试、在服务器上验证的：真实网站、内存、Chrome 的下载。
- 收尾时对这一阶段的产品代码做一次改错检查。

## 8. 边界与已接受的风险

| 项 | 说明 |
|---|---|
| 内存 | 容器上限维持 2 GiB，不调。重网页一页就是 1 GiB 上下；网页开着不关、或者两个对话同时开重网页，会顶到上限，内核结束一个网页的进程，那个页面卡住，agent-browser 换成空白页。后端不在这个上限里，不受影响。靠系统提示要求用完关掉 |
| 进程数 | 一个浏览器约 200 个线程，都算在 1024 的上限里。同时开着三四个浏览器就可能用满，这时新的命令执行不了 |
| 不关的浏览器 | 对话没运行 `close` 时，浏览器继续占着内存，闲置 10 分钟后自己退出（6.1）；容器重启时也会退出 |
| 不更新 | agent-browser 和 Chrome 固定在装进镜像时的版本（重建镜像时 Chrome 会换成当时最新的），浏览器的安全漏洞不修，"Chrome 是否过时"的检查也关了。恶意网页利用漏洞，最多拿到容器里的 root，和 agent 本来的权限一样 |
| Chrome 自己联网 | Chrome 会连几个 Google 的服务：第 1 步跟踪到 `clients2.google.com`、`play.google.com`、`www.google.com`，还用 Google 的加密域名解析服务查过地址。agent-browser 启动它时已经关了后台联网，仍然挡不全。这是 Chrome 本身的行为，不是 agent-browser 收集使用统计。不专门处理：服务器上这些连接走代理或者连不上，都不影响打开网页 |
| 浏览器自带的沙箱关着 | 以 root 运行必须加 `--no-sandbox`。边界是容器，和上一条一样 |
| 反爬 | 百度出验证码、知乎返回 403（WSL2 试用）；服务器的出口 IP 可能更容易被拦。不想办法绕开 |
| 不能登录 | 要登录才看得到的内容读不到；系统提示要求遇到时告诉开发者，不在对话里要密码 |
| 长页面 | 清单或正文超过 bash 输出的上限（50 KB、2000 行）时只保留最后一段。手册里有只取一部分的办法（`snapshot -s`、`-d`、`read`） |
| 外部内容提示 | 浏览器读进来的内容经 bash 进入上下文，开头没有外部内容提示，和 curl 一样（全仓审阅第 17 项，推后） |
| 提示注入 | 网页里的指令可能诱导模型用浏览器做事。不登录时不会以开发者的名义发东西；在公开网站上提交表单（比如匿名留言）拦不住。和 DECISIONS 2026-12-10 接受的风险同类 |
| 手册的花费 | 每个对话第一次用浏览器时读一次手册，约 18 KB（英文，大约四五千 token） |
| 镜像变大 | 约 1.4 GB，构建要多几分钟，CI 也一样 |
| 这次要重建容器 | agent 在容器里装过的软件、`/root` 和 `/tmp` 里的文件会没有，工作文件夹保留（SPEC 9.1） |
| 本机模式 | 开发者的电脑上没有浏览器；环境变量照样加，不起作用 |

## 9. 分步计划

每一步完成后都按 AGENTS.md 的收工规则自查，并在本地提交。推送和在服务器上执行命令，每次先问开发者。

| 步 | 内容 | 验证 | 这一步完成的标准 |
|---|---|---|---|
| 1（已完成） | 核实（WSL2 的临时容器，不改仓库）：`AGENT_BROWSER_SESSION` 生效，两个会话是两个浏览器；浏览器不关时会不会自己退出、多久；Chrome 的版本是不是固定；agent-browser 有没有往外发使用统计（有就在镜像里关掉）；用改过的 Containerfile 构建镜像，记大小和时间 | 逐项实测 | 每项有结论，回填本文；和第 6 节不一样的地方先问开发者。结果见 9.1 |
| 2（已完成） | 镜像、执行环境的变量、系统提示、测试；规格和架构说明 | 第 10 节第 1 至 3、6 条 | Windows、WSL2、GitHub Actions 上测试都通过。结果：WSL2 上全部通过（含新加的两条）。Windows 上新加和改过的测试都通过；"后端被强行结束后，正在执行的命令也被结束"一条失败，撤下这一步的改动也一样，原因是 Git 的 `bin\bash.exe` 只是启动器，登记在 STATUS 等开发者决定。GitHub Actions 推送后全部通过，浏览器那一层构建 38 秒，没有超时，`ci.yml` 不用改 |
| 3（已完成） | 部署：服务器上更新代码、重建镜像和容器、重启后端 | 第 10 节第 4、5 条 | 服务器上的两条都符合。结果见 9.2 |
| 4（已完成） | 收尾：系统提示写明会话已经分好（9.2 的发现），服务器上再实测一次；改错检查；STATUS；本文移到 `docs/phases/done/` | 第 10 节全部；实测时模型不再自己生成会话名、不加 `--session` | 都满足，只有两处例外：Windows 上待决 5 那条测试仍然失败，B-4 以前就是这样；CLI 上的显示由开发者看。结果见 9.3 |

### 9.1 第 1 步的结果

2026-12-10，在 WSL2 里。把 Containerfile 复制到临时目录，加上 6.1 的安装那一层，构建测试用的镜像，再用它起一个临时容器（和服务器一样的上限），用 `podman exec -e AGENT_BROWSER_SESSION=…` 模拟执行环境加的变量。试完删掉容器，仓库没动。

| 核实的事 | 结果 |
|---|---|
| 会话变量 | 生效。`tga-1`、`tga-2` 各起一套后台进程和 Chrome，各开一个 `data:` 网页，取标题各是各的；`agent-browser session list` 列出两个会话；变量是 `tga-1`、命令里写 `--session tga-2` 时取到的是 `tga-2` 的；关掉 `tga-1` 不影响 `tga-2`；都关掉以后容器里没有 Chrome 和后台进程 |
| 不关会不会自己退出 | 会。帮助和手册写明：后台进程闲置 1 小时退出（`AGENT_BROWSER_IDLE_TIMEOUT_MS`，0 是不退出），它启动的 Chrome 跟着退出，后台进程被强行结束时也一样 |
| Chrome 的版本 | 不固定。程序里没有写死版本号，安装时读 Chrome for Testing 的"最新可用版本"清单 |
| 使用统计 | agent-browser 没有：帮助和手册不提；程序里的 telemetry、analytics、amplitude 字样分别来自打包进去的监控库接口、网页请求的分类词表和一张 SVG 属性表。打开一个本地的 `data:` 网页时跟踪了 15 秒的网络连接：agent-browser 的后台进程连过一次外网，是"Chrome 是否过时"的检查（读 `chromereleases.googleblog.com`），`AGENT_BROWSER_NO_VERSION_CHECK=1` 可以关；其余的连接都是 Chrome 自己的（第 8 节"Chrome 自己联网"） |
| 构建镜像 | 新加的这一层 208 秒（底下几层用缓存），镜像 1.41 GB；npm 照样提示要 Node 22，安装正常 |

和第 6 节原来写的不同的三处，开发者 2026-12-10 同意按建议改，已经写进上文：

- 关掉"Chrome 是否过时"的检查（6.1）；
- 浏览器闲置 10 分钟就退出，原来是默认的 1 小时（6.1）；
- Chrome 自己连 Google 的服务，接受、不专门处理（第 8 节）。

### 9.2 第 3 步的结果

2026-12-10，在服务器上。照部署说明第 3 节和 9.3 做，只是先构建新镜像、再停旧容器：构建要下载 Chrome，失败时旧容器照常运行。部署说明 9.3 也改成了这个顺序。

| 项 | 结果 |
|---|---|
| 构建 | 浏览器那一层 144 秒（底下几层用缓存），经服务器上配好的网络从 storage.googleapis.com 下载了 Chrome 160.0.8195.19；镜像 1.41 GB。旧镜像正好是新镜像底下的几层，不另占地方；磁盘映像用了 1.5 GB |
| 重建和重启 | 容器和后端都正常启动，后端日志写的是"执行环境：容器 tga-sandbox"；容器里是 agent-browser 0.45.0，两个环境变量都在 |
| 试用 | 用单独的会话名：第一次打开（启动浏览器）2.9 秒，打开必应 1.9 秒，取得到清单；关掉以后没有 chrome 进程 |
| 实测（完成标准第 5 条） | 新建对话 651，模型 deepseek/deepseek-flash，让它用浏览器在必应上搜索"SQLite WAL 模式"，打开第一条结果读正文。27.6 秒做完，调用了 9 次 bash：先读手册；打开必应的搜索结果页；结果是后加载的，取了几次清单，再用 `wait` 等到；点进第一条（sqlite.org 首页）读正文；最后自己运行了 `close`。回答里有标题、网址和三句话的概要，还指出这一页没讲 WAL，给了 WAL 文档的网址 |
| 内存 | 进程占用（memory.stat 的 anon）从 22 MiB 涨到最高 333 MiB，回答结束 15 秒后是 20 MiB。连文件缓存在内的总数是 947、1325、951 MiB，多出来的文件缓存是构建镜像和读 Chrome 的文件留下的，内存紧张时可以回收 |
| 会话名 | 模型照手册的建议，先运行 `agent-browser session id --scope worktree --prefix task` 生成会话名，之后每条命令都带 `--session`，没用上执行环境给的 `tga-651`。手册的理由是很多 agent 框架每条命令开一个新的 shell，变量留不住；模型不知道我们已经按对话设好了。生成的名字由当前目录算出，同一个目录每次都一样（`/workspace/651` 总是 `task-abbfa76b8c79`），所以对话之间仍然各用各的浏览器；两个对话都先 `cd` 到同一个目录再生成时才会撞上 |

### 9.3 第 4 步的结果

2026-12-10。

| 项 | 结果 |
|---|---|
| 会话名的复测 | 系统提示加上"会话已经分好"（6.3），服务器照部署说明第 3 节更新、重启后端（不用重建镜像）。新建对话 743，同一个模型、同一条消息：27.1 秒，9 次 bash，没有一次生成会话名或带 `--session`，用的是执行环境给的会话名。这次模型用 `eval` 跑一段脚本取出搜索结果，直接打开第一条的网址读正文，最后自己运行了 `close`。进程占用的内存从 19 MiB 涨到最高 329 MiB，回答结束 15 秒后 18 MiB，没有留下 chrome 进程 |
| 改错检查 | 对这一阶段的产品代码改错 11 处。会话变量 8 处：不分对话、不带、调用方的变量反而被盖过、变量名写错、容器模式不带、本机模式后端自己的变量盖过对话的、两种模式建执行环境时对话编号传错。系统提示 3 处：没有浏览器那句、不写会话已经分好、本机模式也写了浏览器。WSL2 上 11 处都跑了；Windows 上跑了 9 处，另外 2 处只有容器模式的测试查得出来。一开始发现 10 处，没发现"本机模式后端自己的变量盖过对话的"；`execution-env.test.ts` 的会话名测试加了"后端自己设了同名变量"一步以后，这一处也被发现。镜像里的两个环境变量没有自动测试，没有放进改错，第 3 步在服务器上直接看过它们都在 |
| Windows 那条一直失败的测试 | 改错检查是在 Git Bash 里启动的，基准里"后端被强行结束后，正在执行的命令也被结束"通过了；从 PowerShell 跑一直失败。PowerShell 的 PATH 先找到 Git 的 `bin\bash.exe`（启动器），Git Bash 的先找到 `usr\bin\bash.exe`。和 STATUS 待决 5 的分析一致，已补进 STATUS 和规格第 8 节"后端重启" |
| 质量检查（完成标准第 6 条） | GitHub Actions：f7e5715、7e8ed90、f8da3f4 都通过。WSL2：check、lint 通过，测试 475 条通过、2 条跳过。Windows（PowerShell）：check、lint 通过；测试有 4 条失败，一条是待决 5，另外 3 条（网页抓取和模型请求的测试）超过 5 秒的默认超时，单独重跑这 3 个文件 45 条全部通过。第 2 步时也有过这样的超时，登记在 STATUS |
| CLI 上看得到每一步 | 用和 CLI 同一套协议读过对话 651、743 的条目，每次调用和结果都在；CLI 显示工具调用的方式没有变（每次调用一行 `▸ bash …`）。CLI 上实际的样子由开发者看 |

## 10. 完成标准

自动测试：

1. 现有的测试全部通过；系统提示是新的文字。
2. 每个对话执行的命令带着自己的会话名（各平台）。
3. 容器模式：两个对话的浏览器互不干扰；关掉以后容器里没有留下浏览器进程（WSL2、GitHub Actions）。

手动验证（服务器上）：

4. 重建以后 agent-browser 能用，Chrome 下载成功。
5. 用国内的模型（比如 deepseek-flash）让 TGA 做一件 web_fetch 做不了的事：在必应上搜索，再读第一条结果的正文。CLI 上看得到每一步；做完浏览器关掉，内存回落。

质量检查：

6. Windows、WSL2、GitHub Actions 上 `npm run check`、`npm run lint`、`npm test` 都通过。
7. 规格、架构说明、部署说明和实际一致。
