#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
node scripts/cger/desktop-pack.mjs win
ver=$(sed 's/^v//' VERSION)
cd scripts/cger
makensis -V2 -INPUTCHARSET UTF8 -DVERSION="$ver" windows.nsi
