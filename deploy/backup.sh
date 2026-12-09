#!/bin/bash
# TGA 的备份（deploy/README.md 第 7 节）：tga.db 用 VACUUM INTO 生成一致的副本，和数据目录里的其他文件打成一个包，
# 经管道用 age 加密，作为一个 Release 上传到 GitHub 私有仓库。旧的 Release 不删。
# 由 tga-backup.service 以 root 运行，tga-backup.timer 每周触发一次；手动备份一次：sudo systemctl start tga-backup。
# 配置在 /etc/tga/backup.env（归 root，权限 600）：BACKUP_REPO、GH_TOKEN、AGE_RECIPIENT。
# 令牌只交给 gh：不打印，也不让以 tga 身份运行的命令继承到（那些进程的环境变量 tga 读得到）。
set -euo pipefail

readonly CONFIG=/etc/tga/backup.env
readonly PARENT=/home/tga/.tgagent
readonly DATA=$PARENT/server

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

# 2. 以 tga 身份打包，只读得到 tga 自己能读的文件。排除正在用的 tga.db 和它的 -wal、-shm，单实例锁 server.lock
#    和它的 -journal（锁是这个 SQLite 文件上的排他事务），没写完的临时文件（这几条只认 server/ 下面一层），
#    换上第 1 步的副本；包里的顶层是 server/。
#    改名只改副本自己（S：不改符号链接的目标，工作文件夹里指向 tga.db 的链接保持原样）。
#    经管道直接加密，磁盘上不留没加密的包。tar 退出码 1 是打包时有文件正好被改动，不算失败。
stamp=$(date -u +%Y%m%dT%H%M%SZ)
archive="$out_dir/tga-backup-$stamp.tar.age"
set +e
runuser -u tga -- tar --create --file=- \
	--anchored --no-wildcards-match-slash \
	--exclude=server/tga.db --exclude=server/tga.db-wal --exclude=server/tga.db-shm \
	--exclude='server/server.lock*' --exclude='server/*.tmp' \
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

# 3. 作为一个 Release 上传到私有仓库。令牌只在这条命令的环境变量里。
GH_TOKEN=$GH_TOKEN gh release create "backup-$stamp" "$archive" --repo "$BACKUP_REPO" \
	--title "backup-$stamp" --notes "TGA 数据目录的加密备份（age）。恢复的方法见 TGA 仓库的 deploy/README.md。"
echo "已上传 backup-$stamp（$(stat -c %s "$archive") 字节）"
