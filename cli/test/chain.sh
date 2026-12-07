#!/bin/sh
set -eu
cli_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$cli_root"

top="$cli_root"
node "$top/test/chain-walk.mjs"
