#!/bin/bash
# TGA 的备份（deploy/README.md 第 7 节）。一次备份是 GitHub 私有仓库里的一个 Release，里面两个用 age 加密的包：
# - tga-backup-<时间>.tar.age：tga.db（用 VACUUM INTO 生成的一致副本）和数据目录里工作文件夹以外的文件；
# - tga-workspace-<时间>.tar.age：工作文件夹 workspace/。
# 分成两个包、先传第一个：工作文件夹是 agent 随便用的地方，可能很大，它的包传不成时不能连累 tga.db。
# 旧的 Release 不删。
# 由 tga-backup.service 以 root 运行，tga-backup.timer 每周触发一次；手动备份一次：sudo systemctl start tga-backup。
# 配置在 /etc/tga/backup.env（归 root，权限 600）：BACKUP_REPO、GH_TOKEN、AGE_RECIPIENT。
# 令牌只交给 gh：不打印，也不让以 tga 身份运行的命令继承到（那些进程的环境变量 tga 读得到）。
set -euo pipefail

readonly CONFIG=/etc/tga/backup.env
readonly PARENT=/home/tga/.tgagent
readonly DATA=$PARENT/server
# 工作文件夹的包最多这么大（字节）：GitHub 要求 Release 里的每个文件小于 2 GiB。超过了这一次就不传它。
readonly WORKSPACE_MAX=$((2000 * 1024 * 1024))

if [ ! -f "$CONFIG" ]; then
	echo "找不到 $CONFIG，先照 deploy/README.md 7.2 建好" >&2
	exit 1
fi
if [ "$(stat -c '%U %a' "$CONFIG")" != "root 600" ]; then
	echo "$CONFIG 要归 root、权限 600，免得别的账户读到令牌" >&2
	exit 1
fi
BACKUP_REPO='' GH_TOKEN='' AGE_RECIPIENT=''
# shellcheck source=/dev/null
source "$CONFIG"
# 文件里写了 export 也不导出：以 tga 身份运行的命令不能继承到令牌。
export -n BACKUP_REPO GH_TOKEN AGE_RECIPIENT
for name in BACKUP_REPO GH_TOKEN AGE_RECIPIENT; do
	if [ -z "${!name}" ]; then
		echo "$CONFIG 里没有 $name" >&2
		exit 1
	fi
done
if [ ! -f "$DATA/tga.db" ]; then
	echo "找不到 $DATA/tga.db" >&2
	exit 1
fi

# 临时目录在服务的单独 /tmp 里（PrivateTmp），后端看不到。tga.db 的副本由 tga 写，放在 tga 建的目录里；
# 加密后的包放在只有 root 能进的目录里。
copy_dir=$(runuser -u tga -- mktemp -d)
out_dir=$(mktemp -d)
trap 'rm -rf "$copy_dir" "$out_dir"' EXIT

# 1. 以 tga 身份生成 tga.db 的一致副本：后端照常运行。root 打开 WAL 模式的库，可能建出归 root 的 -wal、-shm，
#    之后后端就打不开了。
runuser -u tga -- sqlite3 -cmd '.timeout 10000' "$DATA/tga.db" "VACUUM INTO '$copy_dir/tga.db'"

# 2. 第一个包：数据目录里工作文件夹以外的文件。以 tga 身份打包，这些文件都是 tga 自己的。
#    排除工作文件夹（第 4 步另打一个包），正在用的 tga.db 和它的 -wal、-shm，单实例锁 server.lock 和它的 -journal
#    （锁是这个 SQLite 文件上的排他事务），笔记的全文索引 memory/index.db 和它的 -journal（派生的，后端启动时重建），
#    向量模型 models/（约 123 MB，后端启动时重新下载；只排除这个目录，models.json 照常备份），
#    没写完的临时文件（数据目录顶层、memory/ 和它下面一层），换上第 1 步的副本；包里的顶层是 server/。
#    改名只改副本自己（S：不改符号链接的目标，数据目录里指向别处的链接保持原样）。
#    经管道直接加密，磁盘上不留没加密的包。tar 退出码 1 是打包时有文件正好被改动，不算失败。
stamp=$(date -u +%Y%m%dT%H%M%SZ)
archive="$out_dir/tga-backup-$stamp.tar.age"
set +e
runuser -u tga -- tar --create --file=- \
	--anchored --no-wildcards-match-slash \
	--exclude=server/workspace \
	--exclude=server/tga.db --exclude=server/tga.db-wal --exclude=server/tga.db-shm \
	--exclude='server/server.lock*' --exclude='server/*.tmp' \
	--exclude='server/memory/index.db*' --exclude='server/memory/*.tmp' --exclude='server/memory/*/*.tmp' \
	--exclude=server/models \
	--transform='s,^tga\.db$,server/tga.db,S' \
	--directory="$PARENT" server \
	--directory="$copy_dir" tga.db |
	age --encrypt --recipient "$AGE_RECIPIENT" --output "$archive"
codes=("${PIPESTATUS[@]}")
set -e
if [ "${codes[0]}" -gt 1 ] || [ "${codes[1]}" -ne 0 ]; then
	echo "打包或加密失败（tar 退出码 ${codes[0]}，age 退出码 ${codes[1]}）" >&2
	exit 1
fi

# 3. 在私有仓库建一个 Release，把第一个包传上去。令牌只在这条命令的环境变量里。
GH_TOKEN=$GH_TOKEN gh release create "backup-$stamp" "$archive" --repo "$BACKUP_REPO" \
	--title "backup-$stamp" --notes "TGA 的加密备份（age）：tga-backup 是 tga.db 等文件，tga-workspace 是工作文件夹。恢复的方法见 TGA 仓库的 deploy/README.md。"
echo "已上传 backup-$stamp（$(stat -c %s "$archive") 字节）"
rm -f "$archive"

# 4. 第二个包：工作文件夹，传到同一个 Release 里。从这里起出了错，第一个包已经传好了。
#    以 root 打包：容器里的 root 能把文件的归属改成容器里别的用户（解开带归属的压缩包就会这样），这些文件在服务器上
#    归 tga 的从属用户编号，tga 自己不一定读得了。tar 不跟随符号链接，读不到工作文件夹以外的文件。
#    边打边量：超过 WORKSPACE_MAX 就停下、不上传，所以临时文件最多占这么多系统盘。
#    tar 的报错先收着：超过上限时管道被截断，它报的"写不进去"只会让人看错原因，不打印；其余情况照常打印。
if [ ! -d "$DATA/workspace" ]; then
	echo "没有工作文件夹，只备份了 tga.db 等文件"
	exit 0
fi
workspace_archive="$out_dir/tga-workspace-$stamp.tar.age"
set +e
tar --create --file=- --directory="$PARENT" server/workspace 2>"$out_dir/tar.log" |
	age --encrypt --recipient "$AGE_RECIPIENT" |
	head --bytes=$((WORKSPACE_MAX + 1)) >"$workspace_archive"
codes=("${PIPESTATUS[@]}")
set -e
size=$(stat -c %s "$workspace_archive")
if [ "$size" -gt "$WORKSPACE_MAX" ]; then
	echo "工作文件夹没有备份：加密后超过 $((WORKSPACE_MAX / 1024 / 1024)) MiB，GitHub 收不下（deploy/README.md 第 7 节）。tga.db 等文件已经备份" >&2
	exit 1
fi
cat "$out_dir/tar.log" >&2
if [ "${codes[0]}" -gt 1 ] || [ "${codes[1]}" -ne 0 ]; then
	echo "工作文件夹没有备份：打包或加密失败（tar 退出码 ${codes[0]}，age 退出码 ${codes[1]}）。tga.db 等文件已经备份" >&2
	exit 1
fi
GH_TOKEN=$GH_TOKEN gh release upload "backup-$stamp" "$workspace_archive" --repo "$BACKUP_REPO"
echo "已上传工作文件夹（$size 字节）"
