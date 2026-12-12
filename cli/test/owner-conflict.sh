#!/bin/sh
# Called by empty-repo.sh with disposable APDS and a serving Git gateway.
set -eu
cli=$1
scratch=$2
gateway=$3
publisher="$scratch/device-a"
other="$scratch/device-b"
source="$scratch/owner-checkout"
git init -qb main "$source"
commit() {
  git -C "$source" add .
  git -C "$source" -c user.name=Owner -c user.email=fixture@example.invalid commit -qm "$1"
}
publish() { node "$cli" publish --data "$1" --source "$source" --branch main; }
printf 'base\n' > "$source/base"
commit base
publish "$publisher" > "$scratch/conflict-base"
cp -R "$publisher" "$other"
base=$(git -C "$source" rev-parse HEAD)
printf 'a\n' > "$source/a"
commit A
a=$(git -C "$source" rev-parse HEAD)
publish "$publisher" > "$scratch/conflict-a"
git -C "$source" switch -qc second "$base"
printf 'b\n' > "$source/b"
commit B
git -C "$source" branch -f main HEAD
publish "$other" > "$scratch/conflict-b"
repo=$(node -pe "Buffer.from(JSON.parse(require('fs').readFileSync(process.argv[1])).repoId,'base64').toString('base64url')" "$scratch/conflict-base")
if node "$cli" sync --data "$scratch/conflict-reader" --repo="$repo" --peer "ws://${ANBOT_APDS_ORIGIN#*://}" >"$scratch/conflict-output" 2>&1; then
  echo 'A reader selected a conflicting owner tip' >&2; exit 1
fi
grep -q 'Conflicting writer updates' "$scratch/conflict-output"
node --input-type=module - "$scratch" "$gateway/api/git/$repo/overview" <<'JS'
import assert from 'node:assert/strict'
import fs from 'node:fs'
const [dir,url] = process.argv.slice(2)
const tips = ['a','b'].map(suffix => JSON.parse(fs.readFileSync(dir + '/conflict-' + suffix)).updateId).sort()
const response = await fetch(url)
assert.equal(response.status,409)
const gitUrl = url.replace('/api/git/', '/git/').replace('/overview', '.git/info/refs?service=git-upload-pack')
assert.equal((await fetch(gitUrl)).status, 409)
assert.deepEqual((await response.json()).tips,tips)
fs.writeFileSync(dir + '/conflict-view.json', JSON.stringify({ repo: new URL(url).pathname.split('/')[3], tips }))
for (const id of tips) assert.ok(fs.readFileSync(dir + '/conflict-output','utf8').includes(id))
JS
if [ "${4:-}" = "--leave-conflict" ]; then exit 0; fi
# An owner-signed fast-forward of both Git histories resolves both signed tips.
git -C "$source" switch -q main
git -C "$source" -c user.name=Owner -c user.email=fixture@example.invalid merge -qm resolved "$a"
other_update=$(node -pe "JSON.parse(require('fs').readFileSync(process.argv[1])).updateId" "$scratch/conflict-b")
node "$cli" publish --data "$publisher" --source "$source" --branch main --merge-update="$other_update" > "$scratch/resolved"
node "$cli" sync --data "$scratch/conflict-reader" --repo="$repo" --peer "ws://${ANBOT_APDS_ORIGIN#*://}" > "$scratch/conflict-selected"
node -e "const fs=require('fs'), read=p=>JSON.parse(fs.readFileSync(p)); require('assert/strict').equal(read(process.argv[1]).updateId,read(process.argv[2]).updateId)" "$scratch/resolved" "$scratch/conflict-selected"
echo 'PASS: divergent owner signatures yield a conflict with both tips; explicit signed merge resolves it'
