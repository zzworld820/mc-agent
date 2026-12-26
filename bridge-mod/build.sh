#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
JDK_BIN="${JDK_BIN:-/Library/Java/JavaVirtualMachines/jdk-22.jdk/Contents/Home/bin}"
if [[ ! -x "$JDK_BIN/javac" ]]; then
  JDK_BIN="$(dirname "$(command -v javac)")"
fi

API_JAR="$ROOT_DIR/libs/voicechat-api-2.6.27.jar"
CLASSES_DIR="$ROOT_DIR/build/classes"
OUT_JAR="$ROOT_DIR/build/libs/mcagent-voice-bridge.jar"

rm -rf "$CLASSES_DIR"
mkdir -p "$CLASSES_DIR" "$(dirname "$OUT_JAR")"

"$JDK_BIN/javac" \
  --release 21 \
  -encoding UTF-8 \
  -cp "$API_JAR" \
  -d "$CLASSES_DIR" \
  "$ROOT_DIR"/src/main/java/com/mcagent/voicebridge/*.java

cp -R "$ROOT_DIR"/src/main/resources/* "$CLASSES_DIR/"

"$JDK_BIN/jar" cf "$OUT_JAR" -C "$CLASSES_DIR" .
echo "✅ Built: $OUT_JAR"
ls -lh "$OUT_JAR"
