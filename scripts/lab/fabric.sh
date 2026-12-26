#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
ROOT=$PWD
mkdir -p local-server/skill-lab
cd local-server/skill-lab
exec > >(tee -a fabric.log) 2>&1
echo "=== $(date) ==="
rev=f9dd747becbab714f80664f09246858be6a81897
if [[ ! -f baritone-$rev/src/index.ts ]]; then
 curl -fLsS --retry 2 "https://codeload.github.com/nuxdie/baritone-ts/tar.gz/$rev" -o source.tar.gz
 tar -xzf source.tar.gz
 mv "baritone-ts-$rev" "baritone-$rev"
fi
test -f package.json || echo '{"name":"mcagent-lab","private":true}' > package.json
npm install --no-audit --no-fund --ignore-scripts --save-exact mineflayer@4.39.0 vec3@0.1 tsx@4 prismarine-block@1 prismarine-world@3
cp "$ROOT/scripts/lab/fabric.cjs" .
export BARITONE_ROOT="./baritone-$rev/src"
node --import tsx fabric.cjs
