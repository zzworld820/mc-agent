#!/bin/bash
# 给现有实例升级桥接，游戏退出后运行。原包保存在项目 data 中。
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
mods="${1:-$HOME/Desktop/game/minecraft/.minecraft/versions/1.21.11-mcagent/mods}"
name=mcagent-voice-bridge.jar
src="$root/bridge-mod/build/libs/$name"
dst="$mods/$name"
[[ -f "$src" && -d "$mods" && -f "$dst" && ! -L "$dst" ]] || { echo "未找到新包或原有桥接：$dst"; exit 1; }
if cmp -s "$src" "$dst"; then echo '当前版本已安装'; exit 0; fi
mkdir -p "$root/data/bridge-backups"
cp -p "$dst" "$root/data/bridge-backups/$(date +%Y%m%d-%H%M%S)-$$-$name"
tmp=$(mktemp "$mods/.mcagent-bridge.XXXXXX")
trap 'rm -f "$tmp"' EXIT
cp "$src" "$tmp"
cmp "$src" "$tmp"
mv -f "$tmp" "$dst"
cmp "$src" "$dst"
echo "桥接安装成功，请重新启动游戏及 MG"
