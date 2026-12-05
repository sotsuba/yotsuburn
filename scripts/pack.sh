#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${1:-$ROOT_DIR}"

stage="$(mktemp -d)"
trap 'rm -rf -- "$stage"' EXIT

mkdir -p -- "$stage/scripts"
cp -- \
    "$ROOT_DIR/extension.js" \
    "$ROOT_DIR/prefs.js" \
    "$ROOT_DIR/metadata.json" \
    "$ROOT_DIR/stylesheet.css" \
    "$ROOT_DIR/pace.js" \
    "$ROOT_DIR/notify.js" \
    "$ROOT_DIR/resets.js" \
    "$ROOT_DIR/prefs-store.js" \
    "$ROOT_DIR/prefs.json" \
    "$ROOT_DIR/antigravity-statusline.sh" \
    "$ROOT_DIR/claude-statusline.sh" \
    "$ROOT_DIR/LICENSE" \
    "$stage/"
cp -r -- "$ROOT_DIR/icons" "$stage/"
cp -- "$ROOT_DIR/scripts/yotsu" "$ROOT_DIR/scripts/agy-keyring.py" "$stage/scripts/"

mkdir -p -- "$OUT_DIR"
gnome-extensions pack "$stage" -f -o "$OUT_DIR" \
    --extra-source=pace.js \
    --extra-source=notify.js \
    --extra-source=resets.js \
    --extra-source=prefs-store.js \
    --extra-source=prefs.json \
    --extra-source=antigravity-statusline.sh \
    --extra-source=claude-statusline.sh \
    --extra-source=icons \
    --extra-source=scripts \
    --extra-source=LICENSE

echo "Packed: $OUT_DIR/yotsuburn@sotsuba.shell-extension.zip"
