# 部署说明

把 TGA 的后端部署到一台 Ubuntu 24.04 服务器上：后端由 systemd 以专门的 tga 账户常驻，只监听 127.0.0.1；开发者电脑上的 CLI 经 SSH 隧道连过去；每周把数据加密备份到 GitHub 私有仓库（第 7、8 节）。为什么这样做见 [DECISIONS.md](../docs/DECISIONS.md) 2026-12-09"上云（B-1）"。

下面的命令都在服务器上、以能 sudo 的账户执行（直接用 root 登录也一样），另有说明的除外。

## 1. 服务器的准备

- 系统：Ubuntu 24.04 LTS。
- 登录：只用 SSH 密钥，关闭密码登录。
- 防火墙（云服务器的安全组）：入方向只开 22。后端不对外开端口。
- 不要给实例绑定云厂商的角色（比如阿里云的 RAM 角色）：模型的 bash 访问得到实例的元数据服务，绑了角色就能从那里取到临时密钥。
- 网络：后端要访问模型厂商、Exa、Jina 和网页；服务器上的 git 和 npm 要访问 GitHub 和 npm。连不上时，在系统层面自己配置网络。TGA 不读 `HTTP_PROXY` 这类设置，systemd 服务也不继承登录时的环境变量，所以只设环境变量对后端不起作用。

## 2. 安装（只做一次）

1. 时区：发给模型的每条消息都带着发送时间，用的是服务器的系统时区。

   ```bash
   sudo timedatectl set-timezone <你所在的时区，比如 Asia/Shanghai>
   ```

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

4. 代码：放在 `/opt/tgagent`，归 root，tga 只能读，所以模型改不了 TGA 自己的代码。只装运行要用的依赖。

   ```bash
   sudo git clone <本仓库的地址> /opt/tgagent
   cd /opt/tgagent && sudo npm ci --omit=dev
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

   models.json 的格式见 [SPEC.md](../docs/SPEC.md) 第 4 节。TGA.md、tga.db 和工作文件夹由后端自己建。

6. 服务：

   ```bash
   sudo install -m 644 /opt/tgagent/deploy/tga.service /etc/systemd/system/tga.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now tga
   sudo journalctl -u tga -n 20   # 看到"已启动"
   ```

   服务开机自启。存储出错或进程被强行结束时，5 秒后自动重启；models.json 写坏了也会每 5 秒重启一次，日志里一直是同一条错误，改好就起来。

## 3. 更新

```bash
cd /opt/tgagent && sudo git pull --ff-only && sudo npm ci --omit=dev && sudo systemctl restart tga
```

- `deploy/tga.service` 变了的话，重新执行第 2 节第 6 步的前两条命令，再重启服务。
- `deploy/tga-backup.service` 或 `deploy/tga-backup.timer` 变了的话，重新执行 7.2 第 3 步的前两条命令。`deploy/backup.sh` 变了不用另做什么，下次备份就用新的。
- 重启会打断正在进行的回答：已生成的部分保留为一条被中断的回答，重启后重新发送这次请求，回答重新生成，内容可能和中断前不同。
- 你电脑上的代码也要更新到同一个提交：CLI 和后端之间的协议不做版本协商，两边必须出自同一份代码。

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

   第一次同样会建好文件、提示没有 token。`server` 保持默认的 `ws://127.0.0.1:7420`，`token` 填本机 `~/.tgagent/server/token` 的内容。两份配置各自记着当前对话，可以同时开两个 CLI。

## 5. 查看和修改 TGA.md、models.json

- 可以直接问 TGA：让它把 TGA.md 的内容告诉你，或者让它改（`edit_tga_md`）。
- 也可以在服务器上改。`sudoedit` 先把文件复制一份给你编辑，保存时以 tga 的身份写回去，归属和权限不变：

  ```bash
  sudoedit -u tga /home/tga/.tgagent/server/TGA.md
  sudoedit -u tga /home/tga/.tgagent/server/models.json
  ```

- 改了 TGA.md，各对话的下一次请求就用新内容；改了 models.json，在 CLI 里用一次 `/model` 才生效（[SPEC.md](../docs/SPEC.md) 3.13、4.2）。

## 6. 常用检查

| 检查 | 命令 | 应该看到 |
|---|---|---|
| 服务状态 | `systemctl status tga` | `active (running)`，账户是 tga |
| 日志 | `sudo journalctl -u tga -f` | 不带令牌、密钥和对话内容 |
| 密码登录已关 | `sudo sshd -T \| grep -i passwordauthentication` | `passwordauthentication no` |
| 后端只听本机 | `sudo ss -ltnp \| grep 7420` | `127.0.0.1:7420` |
| 数据目录的权限 | `sudo stat -c '%a %U %n' /home/tga/.tgagent/server /home/tga/.tgagent/server/models.json` | `700 tga`、`600 tga` |
| 服务的环境变量里没有密钥 | `sudo cat /proc/$(systemctl show -p MainPID --value tga)/environ \| tr '\0' '\n'` | 只有 systemd 设的几个变量 |
| 备份的定时器 | `systemctl list-timers tga-backup` | 下一次在周一 0 点 |
| 最近一次备份 | `sudo journalctl -u tga-backup -n 20` | 最后是"已上传 backup-……"；失败时写着原因 |

## 7. 备份

每周一服务器时间 0 点，服务器把数据目录加密后上传到你的 GitHub 私有仓库，每次一个 Release，旧的不删；服务器关机错过了，开机后补跑。为什么这样做见 [DECISIONS.md](../docs/DECISIONS.md) 2026-12-09"上云（B-1）"和"备份改为每周一次，旧备份不删"。

- 备份的：tga.db（用 `VACUUM INTO` 生成的一致副本，后端照常运行）、models.json、TGA.md、令牌和 workspace/。不备份 tga.db-wal、tga.db-shm、单实例锁 server.lock 和它的 server.lock-journal，以及没写完的临时文件。
- 怎么做：`deploy/backup.sh` 以 tga 身份生成副本、打包，经管道用 age 加密（服务器上只有公钥），再用 gh 建一个 Release，标签是 `backup-<UTC 时间>`。
- 删除会话不管备份：删掉的数据仍留在已有的备份里。
- 备份失败时不提醒：偶尔看一眼 Releases 页面上最新一个的日期。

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
   sudo journalctl -u tga-backup -n 20   # 看到"已上传 backup-……"
   ```

   私有仓库的 Releases 页面上会多一个 `backup-<UTC 时间>`。以后做大改动之前，也可以这样手动备份一次。

换令牌：`sudoedit /etc/tga/backup.env` 改 `GH_TOKEN` 那一行，再手动备份一次确认。

## 8. 恢复

### 8.1 看看备份里有什么

在你的电脑上（PowerShell）：在私有仓库的 Releases 页面下载附件 `tga-backup-<时间>.tar.age`，解密、解开：

```powershell
age -d -i $env:USERPROFILE\tga-backup-key.txt -o tga-backup.tar <下载的文件>
tar -xf tga-backup.tar
```

得到一个 `server/` 目录：TGA.md、models.json 和 workspace/ 里的文件可以直接看；tga.db 用 sqlite3 或 DB Browser for SQLite 打开。

### 8.2 把服务器还原成某一份备份

这份备份之后的对话都会没有。

1. 在你的电脑上：照 8.1 解密，得到 `tga-backup.tar`，传到服务器。

   ```powershell
   scp tga-backup.tar tga:tga-backup.tar
   ```

2. 在服务器上：停服务，把现在的数据目录改名留着，解开备份，改好归属和权限，启动服务。

   ```bash
   sudo systemctl stop tga
   sudo mv /home/tga/.tgagent/server /home/tga/.tgagent/server.before-restore
   sudo tar -C /home/tga/.tgagent -xf ~/tga-backup.tar
   sudo chown -R tga:tga /home/tga/.tgagent/server
   sudo chmod 700 /home/tga/.tgagent/server
   sudo systemctl start tga
   sudo journalctl -u tga -n 20   # 看到"已启动"
   ```

3. 重开 CLI：开着的 CLI 会继续显示恢复前的内容，新的内容显示不出来。
4. 确认没问题以后，删掉改名留着的旧目录和传上去的包：

   ```bash
   sudo rm -rf /home/tga/.tgagent/server.before-restore ~/tga-backup.tar
   ```
