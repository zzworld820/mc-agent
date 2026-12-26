#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
command -v java >/dev/null || { echo '需要安装 Java 21'; exit 1; }
if [[ -L server || ( -d server && ! -f server/.mg-arena ) ]]; then
  echo 'training/server 已存在且不属于本训练场，未修改。'
  exit 1
fi
mkdir -p server
cd server
touch .mg-arena
if command -v sha256sum >/dev/null; then
  check=(sha256sum -c -)
else
  check=(shasum -a 256 -c -)
fi
url=https://meta.fabricmc.net/v2/versions/loader/1.21.11/0.20.1/2.0.1/server/jar
sha=bb39e1e5d3e02f79a75f20e8aa239e990a0773cd049236e6e1be183e59a1a6bf
if [[ ! -f fabric.jar ]]; then
  curl --fail --location --retry 3 "$url" -o fabric.jar.part
  echo "$sha  fabric.jar.part" | "${check[@]}"
  mv fabric.jar.part fabric.jar
fi
echo "$sha  fabric.jar" | "${check[@]}"
if ! grep -qs '^eula=true$' eula.txt; then
  echo '请本人阅读 https://aka.ms/MinecraftEULA'
  read -r -p '同意 Minecraft EULA 并建立独立训练服吗？输入 yes 同意，其他输入退出。' answer
  [[ "$answer" == yes ]] || exit 1
  echo eula=true >eula.txt
fi
echo '训练服已准备好。仅 --backend fabric 会启动，地址 127.0.0.1:25576'
