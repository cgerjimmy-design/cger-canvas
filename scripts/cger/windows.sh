#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
makensis -V2 -INPUTCHARSET UTF8 -DVERSION="$(sed 's/^v//' VERSION)" scripts/cger/windows.nsi
