# 部署说明

把 TGA 的后端部署到一台 Ubuntu 24.04 服务器上：

- 后端由 systemd 以专门的 tga 账户常驻，只监听 127.0.0.1；开发者电脑上的 CLI 经 SSH 隧道连过去；
- 读、写、编辑、bash 和配置的 stdio MCP 服务在同一个 Podman 容器里执行。HTTP MCP 服务由后端直接连接（第 5、9 节）。
- 每周把数据加密备份到 GitHub 私有仓库（第 7、8 节）。

为什么这样做见 [DECISIONS.md](../docs/DECISIONS.md) 2026-12-09"上云（B-1）"和"执行环境隔离（B-2）"。

下面的命令都在服务器上、以能 sudo 的账户执行（直接用 root 登录也一样），另有说明的除外。

## 1. 服务器的准备

- 系统：Ubuntu 24.04 LTS。内存 4 GiB 以上（容器最多用 2 GiB）；系统盘留出 25 GiB 以上的空余（容器的磁盘映像占 20 GiB）。
- 登录：只用 SSH 密钥，关闭密码登录。
- 防火墙（云服务器的安全组）：入方向只开 22。后端不对外开端口。
- 不要给实例绑定云厂商的角色（比如阿里云的 RAM 角色）：绑了角色，服务器上的程序就能从实例的元数据服务取到临时密钥。模型的 bash 在容器里，连不到元数据服务（9.1 第 4 步）；不绑角色是多一层保险。
- 网络：
  - 后端要访问模型厂商、Exa、Jina 和网页；服务器上的 git 和 npm 要访问 GitHub 和 npm；构建容器镜像要访问 docker.io 和 Ubuntu 的软件源。连不上时，在系统层面自己配置网络。
  - TGA 不读 `HTTP_PROXY` 这类设置，systemd 服务也不继承登录时的环境变量，所以只设环境变量对后端不起作用。
  - 容器里的程序（apt、pip、curl 等）用的是服务器的网络，服务器连得上的，容器也连得上；内网、元数据服务和服务器本机除外（9.1 第 4 步）。

## 2. 安装（只做一次）

1. 时区：发给模型的每条消息都带着发送时间，用的是服务器的系统时区。容器的时区跟着服务器。

   ```bash
   sudo timedatectl set-timezone <你所在的时区，比如 Asia/Shanghai>
   ```

   以后换时区也用这条命令，改完重启容器的服务和后端：

   ```bash
   sudo systemctl --user -M tga@ restart tga-sandbox && sudo systemctl restart tga
   ```

   容器的时区是它启动时定下的。只重启后端的话，发给模型的时间换了时区，容器里 `date` 还是旧的，两边对不上。

2. 软件：git，以及 NodeSource 的 Node 24（Ubuntu 24.04 自带的是 Node 18）。

   ```bash
   sudo apt-get update
   sudo apt-get install -y git ca-certificates curl gnupg
   sudo install -d -m 0755 /etc/apt/keyrings
   curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | sudo gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
   echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main" | sudo tee /etc/apt/sources.list.d/nodesource.list
   sudo apt-get update
   sudo apt-get install -y nodejs
   node -v   # 应该是 v24.x
   ```

3. 运行后端的账户：系统账户，没有密码，不能登录，不在 sudo 组。

   ```bash
   sudo adduser --system --group --home /home/tga --shell /usr/sbin/nologin tga
   ```

4. 代码：放在 `/opt/tgagent`，归 root，tga 只能读，所以模型改不了 TGA 自己的代码。只装运行要用的依赖。安装时设 `ONNXRUNTIME_NODE_INSTALL=skip`：笔记的向量模型用的 onnxruntime-node 在 Linux x64 上默认会另外从 NuGet 下载 GPU 用的 CUDA 文件，TGA 只用 CPU，用不到。经 `sudo env` 设，sudo 默认不把环境变量带过去。新一些的 npm 会报几行 `npm warn install-scripts`，只是提示有依赖带安装脚本，脚本照样运行，不用处理。

   ```bash
   sudo git clone <本仓库的地址> /opt/tgagent
   cd /opt/tgagent && sudo env ONNXRUNTIME_NODE_INSTALL=skip npm ci --omit=dev
   ```

5. 数据目录和 models.json：先建好只有 tga 能进的数据目录。

   ```bash
   sudo install -d -o tga -g tga -m 700 /home/tga/.tgagent /home/tga/.tgagent/server
   ```

   models.json 里有密钥，由你自己从电脑复制过去。在你的电脑上（PowerShell）：

   ```powershell
   scp $env:USERPROFILE\.tgagent\server\models.json <服务器>:models.json
   ```

   再在服务器上把它放进数据目录、删掉家目录里那份：

   ```bash
   sudo install -o tga -g tga -m 600 ~/models.json /home/tga/.tgagent/server/models.json && rm ~/models.json
   ```

   models.json 的格式见 [SPEC.md](../docs/SPEC.md) 第 4 节。TGA.md 和 tga.db 由后端自己建。

6. 执行环境的容器：照 9.1 装好，再回来做下一步。

7. 服务：

   ```bash
   sudo install -m 644 /opt/tgagent/deploy/tga.service /etc/systemd/system/tga.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now tga
   sudo journalctl -u tga -n 20   # 看到"已启动"和"执行环境：容器 tga-sandbox"；向量模型下载、加载好以后还有"向量模型准备好了"（第 5 节）
   ```

   服务开机自启。存储出错或进程被强行结束时，5 秒后自动重启；models.json 写坏了也会每 5 秒重启一次，日志里一直是同一条错误，改好就起来。

   服务文件里带着一组加固选项：文件系统对后端只读，数据目录和 `/home`、`/run/user` 下 tga 本来能写的地方除外；不能提权，碰不了内核参数和设备。数据目录要先建好（第 5 步），不然服务启动不了，日志里是 `Failed to set up mount namespacing`。

## 3. 更新

```bash
cd /opt/tgagent && sudo git pull --ff-only && sudo env ONNXRUNTIME_NODE_INSTALL=skip npm ci --omit=dev
sudo systemctl --user -M tga@ restart tga-sandbox && sudo systemctl restart tga
```

- 容器也要重启：容器里执行工具的守护进程是从 `node_modules` 挂进去的，`npm ci` 把 `node_modules` 整个换掉以后，容器重启才挂得上新的。容器重启不丢装过的软件和文件，但 agent 在里面运行着的进程会被结束。
- 重启后端会打断正在进行的回答：已生成的部分保留为一条被中断的回答，重启后重新发送这次请求，回答重新生成，内容可能和中断前不同。
- 你电脑上的代码也要更新到同一个提交：CLI 和后端之间的协议不做版本协商，两边必须出自同一份代码。
- 这些文件变了的话，另外要做的：

  | 变了的文件 | 要做的 |
  |---|---|
  | `deploy/tga.service` | 重新执行第 2 节第 7 步的前两条命令，再重启服务 |
  | `deploy/sandbox/Containerfile`、`deploy/sandbox/create.sh` | 照 9.3 重建容器 |
  | `deploy/sandbox/user-limits.conf` | 重新执行 9.1 第 4 步的命令，马上生效，不用重启 |
  | `deploy/sandbox/tga-sandbox.service` | 重新执行 9.1 第 9 步的前两条命令，再重启容器的服务 |
  | `deploy/tga-backup.service`、`deploy/tga-backup.timer` | 重新执行 7.2 第 3 步的前两条命令 |
  | `deploy/backup.sh` | 不用另做什么，下次备份就用新的 |

### 3.1 更新到 C-1（Router）：换成全新的数据，只做一次

C-1 起根对话 #1 是 Router，旧的对话不做兼容，服务器上换成全新的数据（[DECISIONS.md](../docs/DECISIONS.md) 2026-12-15"Router 层（阶段 C）"）。旧的对话、笔记和工作文件夹只留在这次的备份里。

1. 手动备份一次，等它做完（命令会等到备份结束才返回），再看日志：

   ```bash
   sudo systemctl start tga-backup
   sudo journalctl -u tga-backup -n 20 -o cat
   ```

   最后两行要是"已上传 backup-……"和"已上传工作文件夹"。少了后一行，工作文件夹没进备份，先别往下做：照日志里的原因处理（比如超过上限时先清理，9.4），再备份一次。

2. 更新代码（第 3 节的第一条命令），先不重启：

   ```bash
   cd /opt/tgagent && sudo git pull --ff-only && sudo env ONNXRUNTIME_NODE_INSTALL=skip npm ci --omit=dev
   ```

3. 停后端，删掉旧数据：tga.db 连同 `-wal`、`-shm`，笔记 `memory/` 整个目录，Router 的卡片留底 `router/`（C-1 以后才有），整理的简报 `dreaming.jsonl`，工作文件夹里每个对话的文件夹（`skills/` 留着）。models.json、mcp.json、token、TGA.md、TGA-Router.md、向量模型 `models/` 和 skill 都留着。

   ```bash
   sudo systemctl stop tga
   sudo rm -f /home/tga/.tgagent/server/tga.db /home/tga/.tgagent/server/tga.db-wal /home/tga/.tgagent/server/tga.db-shm /home/tga/.tgagent/server/dreaming.jsonl
   sudo rm -rf /home/tga/.tgagent/server/memory /home/tga/.tgagent/server/router
   sudo find /home/tga/.tgagent/server/workspace -mindepth 1 -maxdepth 1 ! -name skills -exec rm -rf {} +
   sudo ls -A /home/tga/.tgagent/server /home/tga/.tgagent/server/workspace   # 工作文件夹里只剩 skills
   ```

4. 启动（容器也重启：`npm ci` 换掉了 `node_modules`，第 3 节），看日志：

   ```bash
   sudo systemctl --user -M tga@ restart tga-sandbox && sudo systemctl start tga
   sudo journalctl -u tga -n 20 -o cat   # "已启动"、"执行环境：容器 tga-sandbox"
   ```

   后端新建 #1（Router）和《日常》。

5. 你的电脑上：代码更新到同一个提交；CLI 配置里的 `currentConversation` 改回 `1`（第 4 节）。旧的编号在新库里可能正好是别的对话。打开 CLI 就在 Router，`/list` 里有 `#1  Router` 和《日常》。

6. 记忆整理的模型选择随旧库清掉了。C-1 时转给 worker 的原话在 Router 和 worker 里各有一份，会被整理两遍，所以更新到 C-2（3.2）以后再用 `/model dream` 选。

以后在服务器上实测完、要清掉测试数据时，照第 3、4 步再做一遍，不用再备份。TGA.md 不删，可测试时 worker 可能把测试里说的偏好写进它的用户一节（2026-12-16 复测就写进过一行），清完看一眼，删掉测试写进去的行：`sudoedit -u tga /home/tga/.tgagent/server/TGA.md`。

### 3.2 更新到 C-2（记忆跟上 Router）：清掉测试数据，开启记忆整理

C-2 起记忆整理和搜对话只读 worker，派来的消息只取你的原话，Router 压缩时用专用的摘要（[SPEC.md](../docs/SPEC.md) 3.14、3.19、3.21）。派活消息备注的写法也变了，旧写法的消息不再认得，所以 C-1 留下的测试数据这时清掉（[DECISIONS.md](../docs/DECISIONS.md) 2026-12-16"C-1 留下的几件"）。只做一次：

1. 先看库里有什么：在 CLI 里 `/list`，除了测试用的对话，有没有你自己用过、想留下的内容；有就先别往下做。TGA.md 也看一眼，有没有被测试改过（3.1 最后一段）。
2. 照第 3 节更新代码、重启。
3. 照 3.1 第 3、4 步清掉数据、启动，不用再备份。后端新建 #1（Router）和《日常》，日志里没有出错的行。
4. 你的电脑上：代码更新到同一个提交；CLI 配置里的 `currentConversation` 改回 `1`（第 4 节）。
5. 用 `/model dream` 选整理模型，开启记忆整理：从这时各 worker 的末尾起算，下一个凌晨 3 点第一次整理（SPEC 3.19）。第二天看一眼简报的最后一行，`status` 是 `completed` 或 `idle`，`failedBatches` 是 0：

   ```bash
   sudo tail -n 1 /home/tga/.tgagent/server/dreaming.jsonl
   ```

## 4. 从你的电脑连接

1. SSH 简称：在 `~/.ssh/config` 里给服务器起个简称，比如 `tga`，并设 `ServerAliveInterval 30`、`ServerAliveCountMax 3`，断掉的连接 90 秒内会被发现。下面用 `tga` 指这台服务器。
2. 隧道：开一个窗口运行下面这条命令，用 CLI 时一直开着；断了就重新运行。本机这一端用 17420，因为 7420 留给本机开发用的后端。

   ```powershell
   ssh -N -o ExitOnForwardFailure=yes -L 17420:127.0.0.1:7420 tga
   ```

3. 令牌：

   ```powershell
   ssh tga "sudo cat /home/tga/.tgagent/server/token"
   ```

4. CLI 的配置：第一次打开 `tga cli` 时，它用默认值建好 `~/.tgagent/cli/config.json`，提示里面没有 token，然后退出。把这个文件改成连隧道，`token` 填上一步拿到的令牌：

   ```json
   {
     "server": "ws://127.0.0.1:17420",
     "token": "……",
     "currentConversation": 1
   }
   ```

   然后再打开 `tga cli`。Windows 的 PowerShell 不允许运行 npm 生成的 `tga.ps1` 时，写成 `tga.cmd cli`。

5. 本机的后端：在自己电脑上用 `tga serve` 试新代码时，另用一份配置，用 `--config` 指定，比如：

   ```powershell
   tga.cmd cli --config $env:USERPROFILE\.tgagent\cli\local.json
   ```

   第一次同样会建好文件、提示没有 token。`server` 保持默认的 `ws://127.0.0.1:7420`，`token` 填本机 `~/.tgagent/server/token` 的内容。两份配置各自记着当前对话，可以同时开两个 CLI。本机的后端不带 `--sandbox`，工具直接在你的电脑上执行，不隔离。

## 5. 查看和修改 TGA.md、TGA-Router.md、笔记、skill、models.json 和 MCP 服务

- 可以直接问 TGA：让它把 TGA.md 的内容告诉你，或者让它改（`edit_tga_md`）；笔记也一样，让它搜（`recall`），记、改、删（`note`）。
- 也可以在服务器上改。`sudoedit` 先把文件复制一份给你编辑，保存时以 tga 的身份写回去，归属和权限不变：

  ```bash
  sudoedit -u tga /home/tga/.tgagent/server/TGA.md
  sudoedit -u tga /home/tga/.tgagent/server/memory/global.md
  sudoedit -u tga /home/tga/.tgagent/server/models.json
  ```

- 改了 TGA.md，各对话的下一次请求就用新内容；改了 models.json，在 CLI 里用一次 `/model` 才生效（[SPEC.md](../docs/SPEC.md) 3.13、4.2）。
- TGA-Router.md：给 Router 的分工规矩，比如"保险的事都放一起""出差的事每次新开一个"。可选，没有就不用；只有你自己写，Router 和 worker 都改不了它，跟 Router 说"以后都这样分"时，它会请你写进这个文件。Router 每次请求前读一遍，改完下一次就用新内容，不用重启（[SPEC.md](../docs/SPEC.md) 3.21）：

  ```bash
  sudoedit -u tga /home/tga/.tgagent/server/TGA-Router.md
  ```

  读不了时（比如被换成了文件夹），Router 沿用上次读到的内容，后端日志里有一行出错。
- Router 每条消息附上的各 worker 情况，留底在 `router/cards.jsonl`，只往末尾加行，不设上限，跟着数据目录一起备份。
- 笔记在数据目录的 `memory/` 里：全局的在 `memory/global.md`，对话独享的在 `memory/conversations/<对话编号>.md`（有哪些：`sudo ls /home/tga/.tgagent/server/memory/conversations`）。每条笔记占两行：

  ```
  - 用户的车险 2027-03-15 到期，打算换一家保险公司。
    〔n5130｜记：对话 12 · 条目 5123 · 2026-12-10 20:15〕
  ```

  - 第一行是内容，可以改。第二行〔〕里是编号和来源（哪个对话、对着哪条用户消息、什么时候），由后端写，不要动：改坏了，这条就当作你手写的，编号跟着变。
  - 自己加一条，只写 `- 内容` 一行，算手写的。删掉一条，把它的两行都删掉。
  - 后端每次用到笔记之前，看一眼文件的大小和修改时间，变了就重新读，所以改完马上生效，不用重启（[SPEC.md](../docs/SPEC.md) 3.14）。文件不是合法的 UTF-8 时，后端日志写一行"读不了笔记文件"，这个文件的笔记先不用，往里记笔记会出错，改好就恢复。
  - 手工删掉的笔记，后端发现时也从附上记录（`memory/attached/<对话编号>.jsonl`，每条用户消息附上了哪几条笔记）里清掉，以后不再附上。手工改了内容（没删）的，以前附上的仍是旧的原文。附上记录由后端维护，不用手工改。
- 全文索引 `memory/index.db` 是从笔记文件和 tga.db 派生的（笔记和笔记的向量、以及搜对话用的所有对话的消息），不进备份；删掉它，后端下次启动时重建：笔记马上建好，笔记的向量和对话的消息在后台补，补完时日志里各有一行 `笔记的向量补好了：N 条，用了 X 秒`、`对话的索引补好了：收进 N 条消息，用了 X 秒`，补完之前搜对话要等。
- 向量模型：自动附上、搜笔记和记一条后列出相似的，按意思找笔记要用它（[SPEC.md](../docs/SPEC.md) 3.14）。文件在 `/home/tga/.tgagent/server/models/multilingual-e5-small/`，两个共约 123 MB。
  - 后端第一次启动时从 huggingface.co 下载，以后每次启动只校验。下载和加载都在后台，不推迟启动。
  - 日志：下载了有一行 `下载好了向量模型的文件 …，用了 X 秒`，准备好了有一行 `向量模型准备好了，用了 X 秒`。下载或加载失败是 `向量模型用不了，这次运行照关键词找笔记：<原因>`：这次运行照关键词找笔记，回答照常，下次启动再试。
  - 模型文件不进备份；删掉 `models/`，下次启动重新下载。
  - 后端因此多占约 230 MB 内存（部署时实测 226 MB）；记过很长的笔记以后，推理库多留一些内存，最多约 285 MB。
- skill：在 `/home/tga/.tgagent/server/workspace/skills/` 里，每个文件夹一个，里面的 SKILL.md 开头写着名字和说明（[SPEC.md](../docs/SPEC.md) 3.18）。容器里看到的 `/workspace/skills/` 就是这个文件夹。
  - 有哪些：`sudo ls /home/tga/.tgagent/server/workspace/skills`。没加载上的，日志里有一行 `skill 文件夹 <文件夹> 没能加载：<原因>`（`sudo journalctl -u tga -o cat | grep 'skill 文件夹' | tail`）；TGA 的系统提示末尾也列着，可以直接让它修。
  - 最省事的是让 TGA 装、写、改、删：你要求时它才做，做了会告诉你。怎么装、怎么写，它照两个内置的 skill（`tga-skill-installer`、`tga-skill-creator`）做。
  - 内置的两个每次启动后端时按仓库里的版本重写（`src/server/skills/builtin/`），在服务器上改了、删了，下次启动都会换回去；要改就改仓库，再照第 3 节更新。
  - 自己放一个：文件要归 tga，容器里的 TGA 才改得了、删得掉（容器里的 root 就是服务器上的 tga）。文件夹和 SKILL.md 不能是符号链接，是链接的不加载。先在你的电脑上把文件夹传到服务器：

    ```powershell
    scp -r my-skill tga:
    ```

    再在服务器上搬进去、改归属：

    ```bash
    sudo cp -r ~/my-skill /home/tga/.tgagent/server/workspace/skills/
    sudo chown -R tga:tga /home/tga/.tgagent/server/workspace/skills/my-skill
    rm -r ~/my-skill
    ```

  - 自己改、删：`sudoedit -u tga /home/tga/.tgagent/server/workspace/skills/<文件夹>/SKILL.md`；`sudo rm -r /home/tga/.tgagent/server/workspace/skills/<文件夹>`。
  - 放进去、改了、删了，各对话的下一次请求就用新的目录，不用重启。
  - skill 的脚本要的软件，TGA 用到时自己在容器里装；重建容器以后没了，再用到时再装。常用的加进 `deploy/sandbox/Containerfile`（9.3）。

**启用和检查记忆整理（Dreaming）**

- C-2 做完之前先不要开（3.1 第 6 步）。
- 默认关闭。开发者在 CLI 用 `/model dream` 选择整理模型，所有主对话共用，聊天模型不受影响。第一次只记下当时的末尾。以后每天按服务器的系统时区在凌晨 3 点整理新增内容，停机错过几天也只补一次。重复选择或更换模型不会重置进度。
- `/model dream off` 关闭整理，保留已有记忆，清空待办。已发出的请求仍可能计费，已保存的写入清单会继续完成。重新用 `/model dream` 选择模型时，从当时的对话末尾重新开始。
- 模型选择、进度、待重做的范围和批次在 `tga.db`。整理只改数据目录的 `TGA.md` 用户一节和 `memory/` 下的笔记。启用后，新增的用户原话、助手回复、当前档案和检索出的相关笔记会按阶段发给选择的整理模型，费用单独计算。
- 在服务器上执行 `sudo -u tga tail -n 5 /home/tga/.tgagent/server/dreaming.jsonl` 查看最近五轮。用自定义 `--data` 时换成对应目录。首次运行结束前可能没有文件。简报和数据目录一起备份，不进入对话。
- 每行一轮，时间用 UTC。看 `status` 区分 `idle`（无新增原话）、`completed`（完成）、`partial`（部分完成）和 `failed`（失败）。有失败时看 `failedBatches` 和 `reason`。`droppedBatches` 是其中累计失败 3 轮后放弃的段或批数。这些内容不会再自动重做，原始对话仍可查。认证或额度有问题时先检查所选模型。费用为 `null` 表示未知，`incompleteUsage` 为真说明用量可能不全。

### 5.1 配置 MCP 服务

后端和 CLI 都要先更新到支持 MCP 的版本（第 3 节）。不使用 MCP 时可以省略配置文件。要启用时，在服务器上编辑后端数据目录里的 `mcp.json`。用自定义 `--data` 时换成对应目录。

```bash
sudoedit -u tga /home/tga/.tgagent/server/mcp.json
sudo chmod 600 /home/tga/.tgagent/server/mcp.json
```

以下地址、程序和凭据均为虚构。使用时只保留需要的服务，换成实际的地址、启动命令和工具原名。

```json
{
  "mcpServers": {
    "weather": {
      "type": "http",
      "url": "https://weather.example.com/mcp",
      "headers": { "Authorization": "Bearer EXAMPLE_ONLY" },
      "enabledTools": ["forecast"]
    },
    "catalog": {
      "command": "/usr/bin/node",
      "args": ["/opt/example-catalog/server.mjs"],
      "env": { "CATALOG_KEY": "EXAMPLE_ONLY" },
      "enabledTools": ["lookup"]
    }
  }
}
```

- **HTTP** 由后端带上 `headers` 直连服务。携带凭据时请使用可信的 HTTPS 地址。容器无需拿到请求头。
- **stdio** 的程序和依赖要先装在 agent 容器里。示例中的路径是容器内的路径，默认工作目录是 `/workspace`。重建容器后，镜像里没有的软件要重新安装。容器或程序不可用时，该服务连接失败。
- 凭据放在后端的配置文件中，不要写进 `args`、工作文件夹或仓库。后端只把该服务的 `env` 交给对应程序。同一容器内的其他进程仍可能读到这些变量。请使用权限受限的凭据，服务返回的内容也会交给模型。
- **授权** 对所有主对话、子 agent 和定时任务生效。调用前没有逐次审批。建议用 `enabledTools` 逐项列出服务返回的工具原名，例如 `lookup`。省略这个字段会开放全部工具，也包括下次发现的新增工具。

**保存后在 CLI 执行 `/mcp`**，查看每个服务的连接状态和可用工具数。配置改动无需重启后端。已有对话的下一次模型请求使用新清单。未改动的正常连接会重新获取工具清单。

- 要收回某个服务的全部工具权限，设 `"enabledTools": []`，重载后确认显示已连接、可用工具数为 0。此时服务仍会启动和连接。要停用服务，删除对应条目。要停用全部服务，保存 `{"mcpServers":{}}` 后重载。已经发出的调用可以收尾。
- 把一个服务**换成另一个服务**（比如 `url` 指向了别的服务）时，同时改服务名；不想改名，就等没有对话在回答时再执行 `/mcp`（用 `/tasks` 确认没有定时任务正在送、没有子 agent 在做事）。沿用原名、新服务又有同名的工具时，重载那一刻正在回答的对话可能把按旧服务说明写好的调用发到新服务，参数是照旧说明写的。只改请求头、白名单这类不换服务的改动不用这样。
- 如果面板提示 **mcp.json 未生效**，后端会继续使用上次有效配置，旧权限仍在。修好文件后再次执行 `/mcp`，核对服务和工具数。若配置有效但个别服务连接失败，该服务的旧权限已撤下。检查地址、容器状态或程序路径，修复后再执行 `/mcp`。

## 6. 常用检查

| 检查 | 命令 | 应该看到 |
|---|---|---|
| 服务状态 | `systemctl status tga` | `active (running)`，账户是 tga |
| 日志 | `sudo journalctl -u tga -f` | 不带令牌、密钥和对话内容 |
| 工具在容器里执行 | `sudo journalctl -u tga \| grep 执行环境： \| tail -3` | 最近一次启动写的是 `执行环境：容器 tga-sandbox`；写着"本机，不隔离"就是服务文件漏了 `--sandbox`。之后有 `执行环境：Error: …` 的行，是容器不可用时 Podman 的报错 |
| 向量模型 | `sudo journalctl -u tga -o cat \| grep 向量模型 \| tail -3` | 最近一次启动写的是 `向量模型准备好了，用了 X 秒`；写着 `向量模型用不了` 的，后面是原因（第 5 节） |
| 容器的服务 | `sudo systemctl --user -M tga@ status tga-sandbox` | `active (running)` |
| 容器的日志 | `sudo journalctl _UID=$(id -u tga) _SYSTEMD_USER_UNIT=tga-sandbox.service -n 20` | 容器什么时候启动、停止 |
| 容器里开着的浏览器 | `(cd / && sudo -u tga XDG_RUNTIME_DIR=/run/user/$(id -u tga) podman exec tga-sandbox agent-browser session list)` | 没有对话在用浏览器时是 `No active sessions`；有的话列出会话名，闲置 10 分钟后自己退出 |
| 容器的上限和网络限制 | `systemctl show user@$(id -u tga) -p MemoryMax -p TasksMax -p CPUQuotaPerSecUSec -p IPAddressDeny` | 2147483648、1024、1.5s 和七个网段 |
| 工作文件夹在磁盘映像上 | `findmnt /home/tga/.tgagent/server/workspace` | 来源是 `/dev/loop…[/workspace]` |
| 磁盘映像用了多少 | `df -h /var/lib/tga-sandbox` | 没满；快满了照 9.4 清理 |
| 后端的加固 | `systemd-analyze security tga \| tail -1` | `4.7 OK` 上下；9 以上是服务文件里的加固选项没装上 |
| 密码登录已关 | `sudo sshd -T \| grep -i passwordauthentication` | `passwordauthentication no` |
| 后端只听本机 | `sudo ss -ltnp \| grep 7420` | `127.0.0.1:7420` |
| 数据目录的权限 | `sudo stat -c '%a %U %n' /home/tga/.tgagent/server /home/tga/.tgagent/server/models.json` | `700 tga`、`600 tga` |
| 服务的环境变量里没有密钥 | `sudo cat /proc/$(systemctl show -p MainPID --value tga)/environ \| tr '\0' '\n'` | 只有 systemd 设的几个变量和 `XDG_RUNTIME_DIR`、`PWD` |
| 备份的定时器 | `systemctl list-timers tga-backup` | 下一次在周一 0 点 |
| 最近一次备份 | `sudo journalctl -u tga-backup -n 20` | 最后是"已上传 backup-……"和"已上传工作文件夹"；失败时写着原因 |

## 7. 备份

每周一服务器时间 0 点，服务器把数据目录加密后上传到你的 GitHub 私有仓库，每次一个 Release，旧的不删；服务器关机错过了，开机后补跑。为什么这样做见 [DECISIONS.md](../docs/DECISIONS.md) 2026-12-09"上云（B-1）""备份改为每周一次，旧备份不删"和"备份分成两个包，工作文件夹单独打、有上限"。

- 一次备份是一个 Release，标签是 `backup-<UTC 时间>`，里面两个加密的包：
  - `tga-backup-<UTC 时间>.tar.age`：tga.db（用 `VACUUM INTO` 生成的一致副本，后端照常运行）、models.json、可选的 mcp.json（含服务凭据）、TGA.md、可选的 TGA-Router.md、Router 的卡片留底 `router/cards.jsonl`、笔记（`memory/` 里的文件）、整理的简报 `dreaming.jsonl` 和令牌，就是数据目录里工作文件夹以外的文件。不备份 tga.db-wal、tga.db-shm、单实例锁 server.lock 和它的 server.lock-journal，全文索引 `memory/index.db`（派生的，后端启动时重建），向量模型 `models/`（后端启动时重新下载），以及没写完的临时文件。
  - `tga-workspace-<UTC 时间>.tar.age`：workspace/，各对话的工作文件夹和 skill。
- 分成两个包、先传第一个，是为了工作文件夹的包传不成时不连累 tga.db。工作文件夹的包加密后超过 2000 MiB 就不传（GitHub 要求每个附件小于 2 GiB）：这一次的 Release 里只有第一个包，备份的服务显示失败，日志里写着原因。这时让 agent 清理工作文件夹，或者自己清理（9.4）；不清理的话，工作文件夹就一直不进备份。
- 不备份容器本身：agent 在容器里装的软件、`/workspace` 以外的文件都不在备份里，重建容器以后要重新装。
- 怎么做：`deploy/backup.sh` 以 tga 身份生成 tga.db 的副本、打第一个包；以 root 打工作文件夹的包，因为里面可能有 tga 读不了的文件（比如 agent 解压出来的、归容器里别的用户的）。两个包都经管道用 age 加密（服务器上只有公钥），再用 gh 传到同一个 Release 里。
- 删除会话不管备份：删掉的数据仍留在已有的备份里。
- 备份失败时不提醒：偶尔看一眼 Releases 页面上最新一个的日期，和它是不是有两个附件。

### 7.1 准备（在你的电脑上，只做一次）

1. age 密钥：装 age，生成一对传统的 X25519 密钥。age 1.4.0 起默认生成抗量子密钥（公钥以 `age1pq1` 开头），服务器上 Ubuntu 自带的 age 1.1.1 不认，所以要加 `-pq=false`。

   ```powershell
   winget install FiloSottile.age
   age-keygen -pq=false -o $env:USERPROFILE\tga-backup-key.txt
   ```

   它会打印公钥（`age1` 开头，六十来个字符），7.2 要用。私钥文件只留在你的电脑上，另在密码管理器里存一份：丢了，所有备份都解不开；泄露了，所有备份都能被解开。

2. 私有仓库：在 GitHub 上新建一个私有仓库，专门放备份。勾选"Add a README file"：空仓库建不了 Release。
3. 令牌：GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token。仓库选"Only select repositories"，只选备份仓库；权限只加 Contents，选 Read and write；选一个到期时间，到期前换新的，否则备份会失败。

### 7.2 安装（在服务器上，只做一次）

1. 软件：

   ```bash
   sudo apt-get install -y sqlite3 age gh
   ```

2. 配置：`/etc/tga/backup.env` 只有 root 能读写，模型用的 tga 账户读不到令牌。

   ```bash
   sudo install -d -m 755 /etc/tga
   sudo install -m 600 /dev/null /etc/tga/backup.env
   sudoedit /etc/tga/backup.env
   ```

   写三行，换成你自己的：

   ```bash
   BACKUP_REPO=<你的 GitHub 账号>/<备份仓库>
   GH_TOKEN=<fine-grained 令牌>
   AGE_RECIPIENT=<age1 开头的公钥>
   ```

   这个文件不归 root 或者权限不是 600 时，脚本拒绝备份。

3. 服务和定时器：

   ```bash
   sudo install -m 644 /opt/tgagent/deploy/tga-backup.service /opt/tgagent/deploy/tga-backup.timer /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now tga-backup.timer
   systemctl list-timers tga-backup   # 下一次在周一 0 点
   ```

4. 手动备份一次，确认能用：

   ```bash
   sudo systemctl start tga-backup
   sudo journalctl -u tga-backup -n 20   # 看到"已上传 backup-……"和"已上传工作文件夹"
   ```

   私有仓库的 Releases 页面上会多一个 `backup-<UTC 时间>`，里面两个附件。以后做大改动之前，也可以这样手动备份一次。

换令牌：`sudoedit /etc/tga/backup.env` 改 `GH_TOKEN` 那一行，再手动备份一次确认。

## 8. 恢复

### 8.1 看看备份里有什么

在你的电脑上（PowerShell）：在私有仓库的 Releases 页面下载这次备份的两个附件，`tga-backup-<时间>.tar.age` 和 `tga-workspace-<时间>.tar.age`，解密、解开：

```powershell
age -d -i $env:USERPROFILE\tga-backup-key.txt -o tga-backup.tar <下载的 tga-backup-….tar.age>
age -d -i $env:USERPROFILE\tga-backup-key.txt -o tga-workspace.tar <下载的 tga-workspace-….tar.age>
tar -xf tga-backup.tar
tar -xf tga-workspace.tar
```

解压后的 `server/` 目录可能含有带凭据的 `models.json` 和 `mcp.json`，请妥善保管。TGA.md、`memory/` 里的笔记和 workspace/ 里的文件可以直接看。tga.db 用 sqlite3 或 DB Browser for SQLite 打开。备份里没有全文索引 `memory/index.db`，还原以后后端启动时重建。

只有 `tga-backup-…` 一个附件的 Release 有两种，解开就分得出来：`server/` 里有 `workspace/` 的，是早先的备份，那时只打一个包；没有的，是那一次工作文件夹没备份成（第 7 节）。

### 8.2 把服务器还原成某一份备份

这份备份之后的对话和工作文件都会没有。容器里装的软件不受影响。

工作文件夹不在数据目录所在的系统盘上，在磁盘映像里（9.1 第 3 步），所以分两处还原：数据目录还原到原处，备份里的 `workspace/` 搬进映像。

1. 在你的电脑上：照 8.1 解密，得到 `tga-backup.tar` 和 `tga-workspace.tar`，传到服务器。

   ```powershell
   scp tga-backup.tar tga-workspace.tar tga:
   ```

2. 在服务器上：停掉后端和容器，卸下工作文件夹，把现在的数据目录和工作文件夹各自改名留着。

   ```bash
   sudo systemctl stop tga
   sudo systemctl --user -M tga@ stop tga-sandbox
   sudo umount /home/tga/.tgagent/server/workspace
   sudo mv /home/tga/.tgagent/server /home/tga/.tgagent/server.before-restore
   sudo mv /var/lib/tga-sandbox/workspace /var/lib/tga-sandbox/workspace.before-restore
   ```

3. 解开两个包，把里面的工作文件夹搬进映像，原处留一个空目录给它挂，改好归属和权限。

   ```bash
   sudo tar -C /home/tga/.tgagent -xf ~/tga-backup.tar
   sudo tar -C /home/tga/.tgagent -xf ~/tga-workspace.tar
   sudo mv /home/tga/.tgagent/server/workspace /var/lib/tga-sandbox/workspace
   sudo install -d -o tga -g tga -m 700 /home/tga/.tgagent/server/workspace
   sudo chown -R tga:tga /home/tga/.tgagent/server
   sudo chown tga:tga /var/lib/tga-sandbox/workspace
   sudo chmod 700 /home/tga/.tgagent/server /var/lib/tga-sandbox/workspace
   ```

   - 工作文件夹里的文件，归属照备份里记的还原，不统一改成 tga：容器里别的用户的文件还归那个用户。
   - 这份备份只有一个包时（8.1 末尾）：早先的备份，跳过第二条 `tar`，其余照做；工作文件夹没备份成的那种，工作文件夹只能留着现在的，跳过第二条 `tar`，第三条改成 `sudo mv /var/lib/tga-sandbox/workspace.before-restore /var/lib/tga-sandbox/workspace`。

4. 如有 `mcp.json`，先核对恢复出来的服务、凭据和工具白名单，避免重新启用已撤销的权限。确认后重新挂载，启动容器和后端。

   ```bash
   sudo mount /home/tga/.tgagent/server/workspace
   sudo systemctl --user -M tga@ start tga-sandbox
   sudo systemctl start tga
   sudo journalctl -u tga -n 20   # 看到"已启动"
   ```

5. 重开 CLI，否则仍会显示恢复前的内容，看不到新消息。配置过 MCP 时用 `/mcp` 核对服务状态和可用工具数。
6. 确认没问题以后，删掉改名留着的两个旧目录和传上去的包：

   ```bash
   sudo rm -rf /home/tga/.tgagent/server.before-restore /var/lib/tga-sandbox/workspace.before-restore ~/tga-backup.tar ~/tga-workspace.tar
   ```

## 9. 执行环境的容器

读、写、编辑、bash 和 stdio MCP 服务在同一个 Podman 容器里执行。

- agent 在容器内是 root，可以装软件。容器看不到后端的 models.json、mcp.json、tga.db、令牌、TGA.md 和后端进程。stdio 服务能收到为它配置的环境变量（5.1）。
- 有两处和普通的电脑不一样，都只管 agent 在容器里另建的普通用户，root 不受影响：
  - 用不了 sudo（`tga.service` 的加固选项连带的）。你自己照 9.2 进去时没有这个限制。
  - 进不了 `/workspace`：它归 root、权限 0700。agent 要让这个用户用，得自己放开权限；放开以后，服务器上别的账户还是进不去（9.1 第 3 步）。
- 容器里的 root 对应服务器上的 tga 账户，不是服务器的 root（rootless Podman）。
- 各个对话的工作文件夹和 skill（`skills/`）挂在容器的 `/workspace`，是唯一挂进去的可写目录。
- 容器和工作文件夹都放在一个 20 GiB 的磁盘映像上，写满了也不影响系统盘和后端。
- 内存、CPU、进程数有上限；连不到内网、云厂商的元数据服务和服务器本机，其余的外网照常。
- 装好了浏览器：agent 经 bash 用 agent-browser 操作一个没有界面的 Chrome，每个对话一个，不登录网站，闲置 10 分钟自己退出（[SPEC.md](../docs/SPEC.md) 3.10）。浏览器很占内存，算在上面的上限里。
- 容器停了、坏了，后端照常回复，四个工具出错并说明"执行环境不可用"；容器恢复以后自动连上，不用重启后端。

容器由 tga 账户自己的 systemd（用户级 systemd）管，不是系统服务，所以操作它的命令和 `tga.service` 不一样：

- 容器的服务：`sudo systemctl --user -M tga@ <start、stop、restart、status> tga-sandbox`。
- 以 tga 的身份运行 Podman：`(cd / && sudo -u tga XDG_RUNTIME_DIR=/run/user/$(id -u tga) podman …)`。两处都不能省：
  - `cd /`：tga 进不了你当前所在的目录（比如 `/root`）时，Podman 会报错。写在括号里，命令结束后你还在原来的目录。
  - `XDG_RUNTIME_DIR`：Podman 靠它找到运行状态。它第一次运行时把这个位置记了下来，以后不带、或者带的不一样，就不认原来的容器。

### 9.1 安装（只做一次）

接在第 2 节第 5 步后面做。

1. 软件：

   ```bash
   sudo apt-get install -y podman slirp4netns uidmap
   ```

2. 给 tga 分配一段从属用户编号：容器里除 root 以外的账户（比如 apt 用的 `_apt`）要用。先看这一段有没有被别的账户占用，占了就换一段不重叠的。

   ```bash
   cat /etc/subuid /etc/subgid
   sudo usermod --add-subuids 1000000-1065535 --add-subgids 1000000-1065535 tga
   ```

3. 磁盘映像：在系统盘上建一个 20 GiB 的文件，格式化后挂到 `/var/lib/tga-sandbox`；里面的 `storage/` 放 Podman 的镜像和容器，`workspace/` 放工作文件夹，再挂到数据目录里原来的位置，所以工作文件夹的路径不变。

   ```bash
   sudo fallocate -l 20G /var/lib/tga-sandbox.img
   sudo chmod 600 /var/lib/tga-sandbox.img
   sudo mkfs.ext4 -q -L tga-sandbox -E nodiscard -m 0 /var/lib/tga-sandbox.img
   sudo install -d -m 755 /var/lib/tga-sandbox
   sudo install -d -o tga -g tga -m 700 /home/tga/.tgagent/server/workspace
   echo '/var/lib/tga-sandbox.img /var/lib/tga-sandbox ext4 loop,nofail,X-fstrim.notrim 0 0' | sudo tee -a /etc/fstab
   echo '/var/lib/tga-sandbox/workspace /home/tga/.tgagent/server/workspace none bind,nofail,x-systemd.requires-mounts-for=/var/lib/tga-sandbox 0 0' | sudo tee -a /etc/fstab
   sudo systemctl daemon-reload
   sudo mount /var/lib/tga-sandbox
   sudo chown root:tga /var/lib/tga-sandbox
   sudo chmod 750 /var/lib/tga-sandbox
   sudo install -d -o tga -g tga -m 700 /var/lib/tga-sandbox/storage /var/lib/tga-sandbox/workspace
   sudo mount /home/tga/.tgagent/server/workspace
   findmnt /var/lib/tga-sandbox; findmnt /home/tga/.tgagent/server/workspace   # 两个都列得出来
   ```

   - `-E nodiscard` 和 `X-fstrim.notrim`：不加的话，格式化和每周的 fstrim 会把映像里没用到的部分还给系统盘，这 20 GiB 就不是预先占好的了。
   - `-m 0`：ext4 默认留 5% 只给 root 用，这里用不上。
   - `nofail`：映像挂不上时服务器照常开机，不进救援模式。
   - 映像的顶层归 root:tga、权限 0750，只有 tga 和 root 进得去。agent 在容器里是 root，能放开 `/workspace` 的权限；放开以后，服务器上别的账户还是挡在这一层外面。要挂上以后再改：改的是映像里的根目录，挂载点本身被它盖住了。

4. 上限和网络限制：加在 tga 的用户级 systemd 这个服务上，容器和容器里的所有进程都在它名下。

   ```bash
   sudo install -D -m 644 /opt/tgagent/deploy/sandbox/user-limits.conf /etc/systemd/system/user@$(id -u tga).service.d/user-limits.conf
   sudo systemctl daemon-reload
   ```

   - 上限：内存 2 GiB、CPU 1.5 核、进程 1024 个。
   - 网络：挡住发往内网（10.0.0.0/8、172.16.0.0/12、192.168.0.0/16）、100.64.0.0/10（阿里云的元数据服务 100.100.100.200 在这一段）和链路本地地址的连接，其余放行。容器本来就连不到服务器的 127.0.0.1。
   - 限制只看连接的目标地址。服务器上系统层面的代理如果按域名转发，一个解析到内网地址的域名可能绕过去（[SPEC.md](../docs/SPEC.md) 第 8 节）。
   - 域名解析：容器把请求发给 slirp4netns（10.0.2.3，已放行），它再转发给服务器 `/etc/resolv.conf` 里的地址，这一步也受上面的限制。先看一眼：

     ```bash
     grep nameserver /etc/resolv.conf
     ```

     是 127.0.0.53（Ubuntu 默认）就不用管，再往外转发的是系统自己的 systemd-resolved，不受这里的限制。是上面挡住的网段里的地址时，单独放行它，不然容器里解析不了域名，第 10 步的外网检查会失败：

     ```bash
     printf '%s\n' '[Service]' 'IPAddressAllow=<那个地址>' | sudo tee /etc/systemd/system/user@$(id -u tga).service.d/dns.conf
     sudo systemctl daemon-reload
     ```

     放在单独的文件里，以后重装 `user-limits.conf` 时不会被盖掉。

5. 让 tga 的用户级 systemd 随开机启动：

   ```bash
   sudo loginctl enable-linger tga
   systemctl is-active user@$(id -u tga)   # active
   systemctl show user@$(id -u tga) -p MemoryMax -p TasksMax -p CPUQuotaPerSecUSec -p IPAddressDeny   # 上一步的上限已经生效
   ```

   tga 仍然不能登录、不能 sudo。

6. Podman 的存储位置：指到磁盘映像里。

   ```bash
   sudo install -d -o tga -g tga -m 700 /home/tga/.config /home/tga/.config/containers
   printf '%s\n' '[storage]' 'driver = "overlay"' 'graphroot = "/var/lib/tga-sandbox/storage"' | sudo -u tga tee /home/tga/.config/containers/storage.conf
   ```

7. 镜像：用 `deploy/sandbox/Containerfile` 构建，要几分钟，约 1.4 GB，其中浏览器约 1 GB。浏览器那一层要从 storage.googleapis.com 下载约 200 MB 的 Chrome，服务器上约 2.5 分钟；服务器连不上 Google 的网站时这一步会失败。

   ```bash
   (cd / && sudo -u tga XDG_RUNTIME_DIR=/run/user/$(id -u tga) podman build -t tga-sandbox /opt/tgagent/deploy/sandbox)
   ```

8. 容器：只创建，不启动。工作文件夹给的是磁盘映像里的路径，不是数据目录里的那个入口：映像没挂上时这个路径不存在，容器启动失败，不会把文件写到系统盘上。

   ```bash
   (cd / && sudo -u tga XDG_RUNTIME_DIR=/run/user/$(id -u tga) bash /opt/tgagent/deploy/sandbox/create.sh tga-sandbox /var/lib/tga-sandbox/workspace)
   ```

9. 容器的服务：装在 `/etc/systemd/user/`，只给 tga 启用，开机自启，容器退出了 5 秒后自动重启。

   ```bash
   sudo install -m 644 /opt/tgagent/deploy/sandbox/tga-sandbox.service /etc/systemd/user/tga-sandbox.service
   sudo systemctl --user -M tga@ daemon-reload
   sudo systemctl --user -M tga@ enable --now tga-sandbox
   sudo systemctl --user -M tga@ status tga-sandbox   # active (running)
   ```

10. 检查：

    ```bash
    # 容器里是 root，看不到服务器上的 /home/tga（报 No such file or directory）
    (cd / && sudo -u tga XDG_RUNTIME_DIR=/run/user/$(id -u tga) podman exec tga-sandbox sh -c 'id -un; ls /home/tga')
    # 外网连得上（打印 200 之类的状态码）
    (cd / && sudo -u tga XDG_RUNTIME_DIR=/run/user/$(id -u tga) podman exec tga-sandbox curl -sS -m 10 -o /dev/null -w '%{http_code}\n' https://www.baidu.com/)
    # 元数据服务连不上（几秒后报超时）
    (cd / && sudo -u tga XDG_RUNTIME_DIR=/run/user/$(id -u tga) podman exec tga-sandbox curl -sS -m 5 http://100.100.100.200/latest/meta-data/)
    ```

### 9.2 进容器看看

```bash
(cd / && sudo -u tga XDG_RUNTIME_DIR=/run/user/$(id -u tga) podman exec -it tga-sandbox bash)
```

进去以后是 root，当前目录是 `/workspace`，下面每个对话一个文件夹，名字是对话编号；`skills/` 里是 skill。`exit` 退出，不影响容器。在服务器上直接看工作文件夹：`sudo ls /home/tga/.tgagent/server/workspace`。

### 9.3 重建容器

容器被改坏了，或者改了 `Containerfile`、`create.sh`，就删掉重建。重建以后，agent 装的软件、家目录、`/tmp` 和它登录过的账号都没有了，回到镜像的样子；`/workspace` 里的文件都在。常用的软件想在重建后还在，就加进 `Containerfile`。

```bash
# 改了 Containerfile 时才要这一条：先构建新镜像。要几分钟，这期间旧容器照常运行，构建失败也不影响它
(cd / && sudo -u tga XDG_RUNTIME_DIR=/run/user/$(id -u tga) podman build -t tga-sandbox /opt/tgagent/deploy/sandbox)
sudo systemctl --user -M tga@ stop tga-sandbox
(cd / && sudo -u tga XDG_RUNTIME_DIR=/run/user/$(id -u tga) podman rm tga-sandbox)
# 删掉没用了的旧镜像（构建过新镜像时才有）
(cd / && sudo -u tga XDG_RUNTIME_DIR=/run/user/$(id -u tga) podman image prune -f)
(cd / && sudo -u tga XDG_RUNTIME_DIR=/run/user/$(id -u tga) bash /opt/tgagent/deploy/sandbox/create.sh tga-sandbox /var/lib/tga-sandbox/workspace)
sudo systemctl --user -M tga@ start tga-sandbox
```

后端不用重启：下一次工具调用自动连上新容器。

重新构建镜像时，没改的那几层用上次的缓存。浏览器那一层用不上缓存时（比如它前面装常用工具的那一层改了），下载的是当时最新的 Chrome。

### 9.4 磁盘映像写满了

容器里写文件报"磁盘已满"（No space left on device）时，系统盘、tga.db 和后端都不受影响，工具也还能用，可以让 agent 自己删文件。

要自己清理时，先看是哪里占的：

```bash
df -h /var/lib/tga-sandbox
sudo sh -c 'du -xsh /var/lib/tga-sandbox/workspace/* /var/lib/tga-sandbox/storage' | sort -h | tail
```

`du` 那条整个交给 root 的 shell：你自己的账户进不了这些目录，`*` 要由 root 来展开。

- `workspace/<对话编号>` 大：以 root 删掉里面不要的文件。
- `storage` 大：多半是 agent 在容器里装的软件和缓存，照 9.3 重建容器就清掉了。

写到一个字节都不剩的时候，容器一旦停下（重启服务器、更新代码）就启动不了：Podman 启动容器要写几个小文件，工具的出错说明里是 `database or disk is full`。这时先以 root 删掉工作文件夹里的大文件，再启动容器：

```bash
sudo rm -rf /var/lib/tga-sandbox/workspace/<对话编号>/<不要的文件>
sudo systemctl --user -M tga@ start tga-sandbox
```

### 9.5 磁盘映像没挂上

映像文件坏了、被挪走了，开机时就挂不上。这时服务器照常开机，后端照常回复，tga 的用户级 systemd 和容器不启动，四个工具出错并说明"执行环境不可用"，不会往系统盘上写。

```bash
systemctl --failed                      # 列着 var-lib-tga\x2dsandbox.mount
sudo journalctl -b -u 'var-lib-tga\x2dsandbox.mount'   # 挂不上的原因
```

把原因解决以后，挂上映像和工作文件夹，再启动 tga 的用户级 systemd，容器跟着启动：

```bash
sudo mount /var/lib/tga-sandbox && sudo mount /home/tga/.tgagent/server/workspace
sudo systemctl start user@$(id -u tga)
```

### 9.6 工具报"执行环境不可用"时

读、写、编辑、bash 的出错说明是"执行环境不可用：<原因>"，<原因>是 Podman 的原话，后端日志里也有一行 `执行环境：…`。常见的几种：

| <原因>里有 | 情况 | 怎么办 |
|---|---|---|
| `cannot set up namespace using "/usr/bin/newuidmap"` | 容器的服务停着，或者 Podman 留着命名空间的那个进程没了。这句话前面建议运行 `podman system migrate`，不用照做 | `sudo systemctl --user -M tga@ status tga-sandbox` 看一眼，再 `sudo systemctl --user -M tga@ restart tga-sandbox` |
| `can only create exec sessions on running containers` | 容器没在运行 | 同上 |
| `default OCI runtime "crun" not found` | tga 的用户级 systemd 没在运行（刚开机的头几秒也会这样） | `systemctl status user@$(id -u tga)`；起不来多半是映像没挂上，见 9.5 |
| `mkdir /var/lib/tga-sandbox/storage: read-only file system` | 磁盘映像没挂上 | 9.5 |
| `no container with name or ID "tga-sandbox"` | 容器被删了 | 照 9.3 的后两条命令重新创建、启动 |
| `database or disk is full` | 磁盘映像写满了 | 9.4 |
| `/opt/pi-env/pi-env` not found in $PATH | 更新代码后只重启了后端，没有重启容器 | `sudo systemctl --user -M tga@ restart tga-sandbox` |

容器恢复以后，下一次工具调用自动连上，不用重启后端。
