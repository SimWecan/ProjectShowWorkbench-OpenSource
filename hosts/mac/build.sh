#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PACKAGE_VERSION="$(node -p 'require(process.argv[1]).version' "$REPO_ROOT/package.json")"
# Apple 的短版本只取数字部分，完整版本标记保留在构建版本中。
SHORT_VERSION="${PACKAGE_VERSION#v}"
SHORT_VERSION="${SHORT_VERSION%%[-+]*}"
APP_DIR="$REPO_ROOT/dist/ProjectShow.app"
BIN_DIR="$APP_DIR/Contents/MacOS"
RES_DIR="$APP_DIR/Contents/Resources"
BIN_PATH="$BIN_DIR/ProjectShowHost"
ICON_SRC="$REPO_ROOT/design/brand/AppIcon.icns"

rm -rf "$APP_DIR"
mkdir -p "$BIN_DIR" "$RES_DIR" /tmp/projectshow-swift-cache

if [ -f "$ICON_SRC" ]; then
  cp "$ICON_SRC" "$RES_DIR/AppIcon.icns"
fi
if [ -f "$REPO_ROOT/AI_SETUP.md" ]; then
  cp "$REPO_ROOT/AI_SETUP.md" "$RES_DIR/AI_SETUP.md"
fi

echo "[build-mac] Compiling ProjectShowHost.swift + AxGuiBridge.swift + InspirationCapture.swift..."
swiftc \
  -O \
  -module-cache-path /tmp/projectshow-swift-cache \
  -framework AppKit \
  -framework ApplicationServices \
  -framework Carbon \
  -framework WebKit \
  "$REPO_ROOT/hosts/mac/ProjectShowHost.swift" \
  "$REPO_ROOT/hosts/mac/AxGuiBridge.swift" \
  "$REPO_ROOT/hosts/mac/InspirationCapture.swift" \
  -o "$BIN_PATH"

cat > "$APP_DIR/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>ProjectShow</string>
  <key>CFBundleDisplayName</key><string>Terrafin ProjectshowWorkbench</string>
  <key>CFBundleIdentifier</key><string>top.terrafin.projectshow</string>
  <key>CFBundleVersion</key><string>$PACKAGE_VERSION</string>
  <key>CFBundleShortVersionString</key><string>$SHORT_VERSION</string>
  <key>CFBundleExecutable</key><string>ProjectShowHost</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>NSPrincipalClass</key><string>NSApplication</string>
  <key>LSUIElement</key><false/>
  <key>ProjectShowRepoRoot</key><string>${REPO_ROOT}</string>
  <key>NSAppleEventsUsageDescription</key><string>ProjectShow 需要向已安装的桌面 AI 客户端（如 Gemini、ChatGPT、Kimi）发送窗口激活与对话推送事件。</string>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key><true/>
  </dict>
</dict>
</plist>
PLIST

# Ad-hoc 签名整个 .app 绑定 Info.plist 与图标资源，确保 Apple Silicon LaunchServices 正常识别
codesign --force --deep --sign - "$APP_DIR" >/dev/null 2>&1 || true
touch "$APP_DIR"

echo "[build-mac] Running capture bridge self-test..."
"$BIN_PATH" --capture-selftest

echo "[build-mac] Running AX GUI bridge self-test..."
"$BIN_PATH" --ax-selftest

echo "[build-mac] Running binary --smoke-check..."
"$BIN_PATH" --smoke-check --url http://127.0.0.1:7899

if [ "${PROJECTSHOW_SKIP_MCP_REGISTER:-0}" != "1" ] && [ -f "$REPO_ROOT/scripts/register-mcp-clients.mjs" ]; then
  echo "[build-mac] Registering ProjectShow MCP to installed local AI clients (idempotent)..."
  node "$REPO_ROOT/scripts/register-mcp-clients.mjs" --quiet || true
fi

echo "[build-mac] Built ad-hoc signed macOS bundle at: $APP_DIR"
