#!/bin/bash
# 创建 TGA 的执行环境容器，只创建、不启动。部署和测试共用。
# 用法：create.sh <容器名> <工作文件夹在宿主上的路径>
# 以运行后端的账户执行；镜像 tga-sandbox 要先构建好（podman build -t tga-sandbox deploy/sandbox）。
# 服务器上的完整步骤见 deploy/README.md。
set -euo pipefail

if [ $# -ne 2 ]; then
	echo "用法：$0 <容器名> <工作文件夹>" >&2
	exit 1
fi
name=$1
workspace=$2

case $(uname -m) in
x86_64) arch=x64 ;;
aarch64) arch=arm64 ;;
*)
	echo "pi-env 没有这个架构的守护进程：$(uname -m)" >&2
	exit 1
	;;
esac
# 守护进程用仓库的 node_modules 里那一份，版本总和后端装的 pi-env 一致。
repo=$(cd "$(dirname "$(readlink -f "$0")")/../.." && pwd)
daemon=$repo/node_modules/@earendil-works/pi-env/bin/pi-env-linux-$arch
if [ ! -x "$daemon/pi-env" ]; then
	echo "找不到守护进程 $daemon/pi-env，先在 $repo 里运行 npm ci" >&2
	exit 1
fi
if [ ! -d "$workspace" ]; then
	echo "工作文件夹不存在：$workspace" >&2
	exit 1
fi

# --tz=local               容器的时区和宿主一致，date 和发给模型的时间标记对得上
# --init                   容器里的 1 号进程负责回收结束了的子进程
# --volume …:/workspace    各个对话的工作文件夹，唯一挂进来的可写目录
# --volume …:/opt/pi-env   守护进程，只读
# --network slirp4netns    容器有自己的网络：能上外网，连不到宿主的回环地址
# sleep infinity           容器一直开着，等后端用 podman exec 来启动守护进程
# 不映射端口，不加 --privileged 和额外的权限，不挂 Podman 的套接字，不传后端的环境变量。
exec podman create \
	--name "$name" \
	--tz=local \
	--init \
	--volume "$workspace:/workspace" \
	--volume "$daemon:/opt/pi-env:ro" \
	--workdir /workspace \
	--network slirp4netns \
	localhost/tga-sandbox \
	sleep infinity
