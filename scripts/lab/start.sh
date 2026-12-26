#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
ROOT=$PWD
mkdir -p local-server/skill-lab
cd local-server/skill-lab
if lsof -nP -iTCP:25565 -sTCP:LISTEN >/dev/null; then echo '25565 已占用，停止启动'; exit 1; fi
if ! grep -qs '^eula=true$' eula.txt; then
  echo '请阅读 https://aka.ms/MinecraftEULA ，同意后输入 yes，其他输入退出'
  read -r answer
  [[ "$answer" == yes ]] || exit 1
  echo eula=true > eula.txt
fi
rev=f9dd747becbab714f80664f09246858be6a81897
if [[ ! -f baritone-$rev/src/index.ts ]]; then
  curl -fLsS --retry 2 "https://codeload.github.com/nuxdie/baritone-ts/tar.gz/$rev" -o source.tar.gz
  tar -xzf source.tar.gz
  mv "baritone-ts-$rev" "baritone-$rev"
fi
echo '{"name":"mcagent-lab","private":true}' > package.json
npm install --no-audit --no-fund --ignore-scripts --save-exact mineflayer@4.39.0 vec3@0.1 tsx@4 prismarine-block@1 prismarine-world@3
cp "$ROOT/scripts/lab/"*.cjs .
export BARITONE_ROOT="./baritone-$rev/src"
node --import tsx bot.cjs --check
sed 's|^SERVER_DIR=.*|SERVER_DIR="$PWD"|; /online-mode=false/a\
server-ip=127.0.0.1
' "$ROOT/scripts/paper-server.sh" > paper.sh
if [[ -f server.properties ]] && ! grep -q '^server-ip=127[.]0[.]0[.]1$' server.properties; then echo '请检查测试服绑定地址'; exit 1; fi
exec node server.cjs
