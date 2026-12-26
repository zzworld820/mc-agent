#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
node -e "require('node:sqlite')" || { echo '需要 Node 22.13+ 和 npm'; exit 1; }
npm ci --no-audit --no-fund --ignore-scripts
python3 -m venv .venv-combat
py=.venv-combat/bin/python
if [[ $(uname -s) == Linux && ${MG_TRAIN_DEVICE:-cpu} != cuda ]]; then
  "$py" -m pip install --index-url https://download.pytorch.org/whl/cpu torch==2.8.0
fi
"$py" -m pip install -r training/requirements.txt
"$py" training/combat.py smoke
