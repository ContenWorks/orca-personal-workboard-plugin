#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_NAME="个人工作看板"
BUNDLE_ID="local.workboard.personal-work-board"
APP_DIR="$DIR/app/${APP_NAME}.app"
CONTENTS="$APP_DIR/Contents"
MACOS_DIR="$CONTENTS/MacOS"
RES_DIR="$CONTENTS/Resources"
ZH_LPROJ="$RES_DIR/zh-Hans.lproj"
BIN_PATH="$MACOS_DIR/${APP_NAME}"

mkdir -p "$MACOS_DIR" "$ZH_LPROJ"

cat > "$CONTENTS/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>${APP_NAME}</string>
  <key>CFBundleExecutable</key>
  <string>${APP_NAME}</string>
  <key>CFBundleIdentifier</key>
  <string>${BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${APP_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSRemindersFullAccessUsageDescription</key>
  <string>「个人工作看板」仅用于读取及经您明确确认后同步「Workboard Tasks」清单中的提醒事项。</string>
  <key>NSRemindersUsageDescription</key>
  <string>「个人工作看板」仅用于读取及经您明确确认后同步「Workboard Tasks」清单中的提醒事项。</string>
</dict>
</plist>
EOF

cat > "$ZH_LPROJ/InfoPlist.strings" <<EOF
"CFBundleDisplayName" = "${APP_NAME}";
"CFBundleName" = "${APP_NAME}";
EOF

swiftc -O -framework Foundation -framework EventKit -framework AppKit \
  "$DIR/native/PersonalWorkBoard.swift" -o "$BIN_PATH"

plutil -lint "$CONTENTS/Info.plist"
codesign --force --sign - --identifier "$BUNDLE_ID" "$APP_DIR"
codesign --verify --verbose=2 "$APP_DIR"

LSREG="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
if [[ -x "$LSREG" ]]; then
  "$LSREG" -f "$APP_DIR" >/dev/null 2>&1 || true
fi

echo "Built and signed: $APP_DIR ($BUNDLE_ID)"
