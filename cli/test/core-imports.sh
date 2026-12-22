#!/bin/sh
set -eu
cd "$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
fail=0
# core.mjs has no imports at all; the other platform-free modules may import
# only relative platform-free modules.
if grep -nE '^\s*import[[:space:]\(]' core.mjs; then fail=1; fi
for file in core.mjs chain.mjs git-bundles.mjs git-records.mjs git-writers.mjs upload-grants.mjs wiredove-content.mjs wiredove-sync.mjs media.mjs profile.mjs store.mjs store-browser.mjs sync.mjs; do
  if grep -nE "node:|__dirname|__filename|require\(" "$file"; then fail=1; fi
  if grep -nwE 'Buffer|process|require' "$file"; then fail=1; fi
done
if grep -nE 'node:|__dirname|__filename|require\(' social.mjs ||
  grep -nwE 'Buffer|process|require' social.mjs; then fail=1; fi
if grep -E '^\s*import[[:space:]\(]' social.mjs | grep -vE "from './(core|media|profile|wiredove-content)\.mjs'$"; then fail=1; fi
if grep -nE "from '[^']+'$" media.mjs | grep -vE "from './(core|upload-grants)\.mjs'$"; then fail=1; fi
if grep -nE "from '[^']+'$" profile.mjs | grep -vE "from './(core|upload-grants|wiredove-content)\.mjs'$"; then fail=1; fi
# sync.mjs can also use the shared platform-free inventory reader.
if grep -nE "from '[^']+'$" sync.mjs | grep -v "from './core\.mjs'$" |
  grep -v "from './social\.mjs'$" | grep -v "from './git-records\.mjs'$" |
  grep -vE "from './(chain|git-writers|git-bundles)\.mjs'$" |
  grep -v "from '../lib/record-sync\.js'$"; then fail=1; fi
if grep -nE "^\s*import|node:|__dirname|__filename|require\(" ../lib/record-sync.js ||
  grep -nwE 'Buffer|process|require' ../lib/record-sync.js; then fail=1; fi
if grep -nE "from '[^']+'$" git-records.mjs | grep -vE "from './(core|git-bundles|wiredove-content)\.mjs'$"; then fail=1; fi
if grep -nE "from '[^']+'$" upload-grants.mjs | grep -vE "from './(core|wiredove-content)\.mjs'$"; then fail=1; fi
if [ "$fail" -ne 0 ]; then
  echo 'FAIL: core modules must stay platform-free.' >&2
  exit 1
fi
printf 'PASS: core modules have no platform-only imports or globals.\n'
