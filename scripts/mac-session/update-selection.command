#!/bin/bash
# Run on the Mac. Only replace the code listed below, never models or run data.
set -euo pipefail
cd "$(dirname "$0")/../.."
files=(
  training/selection.py training/experiments.py training/factory.py training/lab.py
  training/lab_check.py training/combat.py training/supervision.py training/hybrid.py
  training/vector.py training/web/index.html training/web/desk.js training/web/style.css
  src/combat/model.js src/combat/tactics.js src/combat/session.js
  training/arena.mjs training/fabric.mjs
)
if [[ $# -gt 1 || ( $# -eq 1 && "$1" != --check ) ]]; then
  echo "仅支持 --check（本地检查）或无参数（更新 Ubuntu）" >&2
  exit 2
fi
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
shasum -a 256 "${files[@]}" > "$tmp/SHA256SUMS"
COPYFILE_DISABLE=1 tar -czf "$tmp/update.tar.gz" "${files[@]}" -C "$tmp" SHA256SUMS
(tar -xzf "$tmp/update.tar.gz" -C "$tmp" && cd "$tmp" && shasum -a 256 -c SHA256SUMS)
if [[ "${1:-}" == --check ]]; then
  echo "本地更新包检查通过，未连接 Ubuntu。"
  exit
fi
if [[ "$(uname -s)" != Darwin ]]; then
  echo "请在 Mac 上运行这个脚本。" >&2
  exit 1
fi
desk=http://127.0.0.1:3100/api/desk
curl -fsS --max-time 12 "$desk" | python3 -c '
import json, sys
d=json.load(sys.stdin)
n=d["nodes"].get("ubuntu", {})
if (d["coordinator"]!="ubuntu" or not n.get("host") or n.get("busy",True)
    or any(t["state"] in ("queued","running","starting","saving","ack") for t in d["tasks"])):
    sys.exit("Ubuntu 不在线、正在工作或队列中还有任务，未更新。")
'
echo "准备更新 Ubuntu。请在本机终端按提示输入 SSH 密码。不会启动训练。"
python3 scripts/mac-session/ubuntu-ssh.py remote '
  set -eu
  umask 077
  cd "$HOME/code/mcagent"
  systemctl --user is-active --quiet mcagent
  stage=$(mktemp -d "$PWD/.selection.XXXXXXXX")
  trap "rm -rf -- \"$stage\"" EXIT
  tar -xzf - -C "$stage"
  (cd "$stage" && sha256sum -c SHA256SUMS)
  files=$(awk "{print \$2}" "$stage/SHA256SUMS")
  backup=$(mktemp -d "$HOME/mcagent-before-selection.XXXXXXXX")
  echo "原代码备份在 $backup"
  for f in $files; do
    test ! -L "$f" && test -d "$(dirname "$f")" || exit 1
    if test -f "$f"; then
      mkdir -p "$backup/$(dirname "$f")"
      cp -p "$f" "$backup/$f"
    elif test "$f" != training/selection.py; then
      echo "缺少原项目文件 $f，请先核对版本。" >&2
      exit 1
    fi
  done
  rollback() {
    echo "更新异常，恢复原代码。" >&2
    for f in $files; do
      if test -f "$backup/$f"; then cp -p "$backup/$f" "$f"
      elif test "$f" = training/selection.py; then rm -f "$f"; fi
    done
    systemctl --user restart mcagent
  }
  trap "rollback; rm -rf -- \"$stage\"" EXIT
  for f in $files; do mv "$stage/$f" "$f"; done
  sha256sum -c "$stage/SHA256SUMS"
  export PATH="$PWD/.runtime/node/bin:$PATH"
  PYTHONPATH=training .venv-combat/bin/python -B -c "import center, combat, lab_check, hybrid, selection; [selection.job(x) for x in selection.SIZES]"
  node --check src/combat/model.js
  node --check src/combat/tactics.js
  node --check src/combat/session.js
  node --check training/arena.mjs
  node --check training/fabric.mjs
  node --check training/web/desk.js
  systemctl --user restart mcagent
  sleep 3
  systemctl --user is-active mcagent
  trap "rm -rf -- \"$stage\"" EXIT
' < "$tmp/update.tar.gz"
for i in {1..10}; do
  if curl -fsS --max-time 8 "$desk" | python3 -c '
import json,sys
d=json.load(sys.stdin)
sys.exit(d.get("selection",{}).get("mode")!="pve-v1" or "4XL" not in d["factory"]["sizes"])
'; then
    echo "选拔功能已就绪。未启动训练。查看 http://127.0.0.1:3100/?page=lab"
    exit 0
  fi
  sleep 2
done
echo "代码已替换，接口尚未确认，请检查 Ubuntu 服务和隧道。" >&2
exit 1
