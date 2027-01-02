#!/bin/bash
set -e
export HOME=/root
export TMPDIR=/tmp
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export TZ=Asia/Shanghai
export NO_PROXY="127.0.0.1,localhost,::1"
export HEPCAT_BACKEND=openai
export HEPCAT_DATA_DIR=/root/.hepcat-gpt/data
export HEPCAT_IPC_SOCK=/data/local/tmp/hepcat-gpt-ipc.sock
export HEPCAT_WEB_HOST=0.0.0.0
export HEPCAT_WEB_PORT=8092
mkdir -p "$HEPCAT_DATA_DIR"
exec node /opt/hepcat-gpt/app/web-panel.mjs
