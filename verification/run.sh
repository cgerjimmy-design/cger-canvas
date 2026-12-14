set -eu
cd "$(dirname "$0")/.."
pnpm install --frozen-lockfile
mkdir -p dist
pnpm --dir apps/web exec tsc --noEmit
pnpm --dir packages/server exec tsc --noEmit
pnpm --dir packages/server exec node --import tsx ../../verification/server-models.mjs
(
  cd packages/workbench
  pnpm exec node --experimental-webstorage --localstorage-file=../../dist/qa-local.sqlite --import ../../verification/host.mjs --import tsx --test --test-force-exit --test-skip-pattern="构建后的插件共享宿主" tests/*.test.ts
)
pnpm --dir packages/plugin-sdk test
pnpm --dir packages/server test
pnpm build
node verification/portable.cjs
cd verification
printf '{"name":"canvas-verification","private":true,"type":"module"}' > package.json
npm install --no-audit --no-fund --no-save --ignore-scripts playwright@1.56.1
node node_modules/playwright/cli.js install chromium
cp ../dist/release/CGER-Canvas.html local.html
node memory-bench.mjs
node memory-regression.mjs
for test in updates minute video-status live-result local-originals families cors share memory memory-nodes oss chat agent multi routes drama threads recall; do node "$test.mjs"; done
cd ..
if [ "$RUNNER_OS" = Windows ]; then
  node scripts/cger/prepare-runtime.mjs win
  export PATH="$PATH:/c/Program Files (x86)/NSIS:/c/Program Files/NSIS"
  if ! command -v makensis >/dev/null; then choco install nsis -y --no-progress; fi
  pnpm build:windows
  powershell.exe -NoProfile -NonInteractive -File verification/verify-win.ps1
else
  node scripts/cger/prepare-runtime.mjs mac
  pnpm build:mac
  mkdir -p "$RUNNER_TEMP/mounted"
  hdiutil attach -nobrowse -readonly -mountpoint "$RUNNER_TEMP/mounted" dist/release/CGER-Canvas-macOS-universal.dmg
  app="$RUNNER_TEMP/CGER 无限画布.app"
  ditto "$RUNNER_TEMP/mounted/CGER 无限画布.app" "$app"
  hdiutil detach "$RUNNER_TEMP/mounted"
  codesign --verify --deep --strict "$app"
  node verification/portable.cjs "$app/Contents/Resources"
  "$app/Contents/MacOS/Canvas" >"$RUNNER_TEMP/app.log" 2>&1 &
  pid=$!
  sleep 9
  kill -0 "$pid"
  kill "$pid"
  wait "$pid" || true
fi
node verification/desktop-update.cjs
