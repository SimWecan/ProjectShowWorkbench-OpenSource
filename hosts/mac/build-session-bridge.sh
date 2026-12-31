#!/usr/bin/env bash
# 独立编译并 ad-hoc 签名多窗口会话桥（绝不重签 ProjectShow.app，保留主 App 辅助功能授权）
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SRC="$ROOT_DIR/hosts/mac/AxSessionBridge.swift"
OUT_DIR="$ROOT_DIR/dist"
OUT_BIN="$OUT_DIR/ax-session-bridge"

mkdir -p "$OUT_DIR"
TMP_BIN="$OUT_DIR/.ax-session-bridge.tmp.$$"
trap 'rm -f "$TMP_BIN"' EXIT

swiftc -O -swift-version 5 -parse-as-library "$SRC" -o "$TMP_BIN"
codesign --force --sign - "$TMP_BIN"
chmod 755 "$TMP_BIN"
mv -f "$TMP_BIN" "$OUT_BIN"
trap - EXIT

echo "Built independent session bridge: $OUT_BIN"
