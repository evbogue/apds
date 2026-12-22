#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
revision=${1:-HEAD}
cd "$root"

set --
while IFS= read -r path; do
  set -- "$@" "$path"
done < bootstrap/seed-files.txt

git archive --format=tar "$revision" -- "$@"
