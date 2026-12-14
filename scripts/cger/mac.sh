#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
test -f dist/release/CGER-Canvas.html
ver=$(sed 's/^v//' VERSION)
cpu=${CGER_MAC_ARCH:-universal}
case "$cpu" in
    universal) targets="arm64 x86_64" ;;
    arm64) targets=arm64 ;;
    x64) targets=x86_64 ;;
    *) echo "Unsupported CGER_MAC_ARCH" >&2; exit 1 ;;
esac
out="dist/release/CGER-Canvas-macOS-$cpu.dmg"
work=$(mktemp -d "$PWD/dist/mac.XXXXXXXX")
stage="$work/image"
app="$stage/CGER 无限画布.app"
r="$app/Contents/Resources"
mkdir -p "$r" "$app/Contents/MacOS"
cp dist/release/CGER-Canvas.html "$r/canvas.html"
cp apps/web/mac/subscriptions.cjs apps/web/mac/updates.cjs dist/cger-canvas-mcp.cjs scripts/cger/Canvas.icns LICENSE "$r/"
node scripts/cger/desktop-pack.mjs mac "$r"
cat > "$app/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>CGER 无限画布</string>
<key>CFBundleDisplayName</key><string>CGER 无限画布</string>
<key>CFBundleVersion</key><string>$ver</string>
<key>CFBundleShortVersionString</key><string>$ver</string>
<key>CFBundleIdentifier</key><string>design.cger.canvas</string>
<key>CFBundleExecutable</key><string>Canvas</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSMinimumSystemVersion</key><string>15.0</string>
<key>NSMicrophoneUsageDescription</key><string>在你开启 Agent 语音对话时听取你的问题，结束时关闭麦克风。</string>
<key>NSSpeechRecognitionUsageDescription</key><string>用本机中文语音识别将问题转成文字，不保存录音。</string>
<key>NSHighResolutionCapable</key><true/>
<key>CFBundleIconFile</key><string>Canvas.icns</string>
</dict></plist>
EOF
plutil -lint "$app/Contents/Info.plist"
for arch in $targets; do
    xcrun swiftc -parse-as-library -swift-version 5 -O -target "$arch-apple-macosx15.0" \
        -module-cache-path "$PWD/dist/ModuleCache" -framework AppKit -framework WebKit \
        apps/web/mac/Canvas.swift apps/web/mac/CanvasVoice.swift apps/web/mac/CanvasMCP.swift -o "$work/$arch"
done
bin="$app/Contents/MacOS/Canvas"
if [ "$cpu" = universal ]; then
    lipo -create "$work/arm64" "$work/x86_64" -output "$bin"
else
    cp "$work/$targets" "$bin"
fi
for arch in $targets; do lipo "$bin" -verify_arch "$arch"; done
codesign --force --sign - "$app"
codesign --verify --deep --strict "$app"
ln -s /Applications "$stage/Applications"
hdiutil create -quiet -ov -format ULMO -volname 'CGER Canvas' -srcfolder "$stage" "$out"
hdiutil verify -quiet "$out"
printf 'Verified %s\n' "$app"
