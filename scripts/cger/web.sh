#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
mkdir -p dist/release
pnpm --dir apps/web exec vite build --mode personal
node apps/web/build-mcp.mjs dist/cger-canvas-mcp.cjs
node apps/web/personal.mjs dist/release/CGER-Canvas.html dist/cger-canvas-mcp.cjs
node scripts/cger/connectors.mjs
