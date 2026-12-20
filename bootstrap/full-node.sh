#!/bin/sh
set -eu

case "${1-}" in
  --help|-h)
    printf '%s\n' 'Usage: sh bootstrap/full-node.sh' \
      'Install locked APDS dependencies and start a local relay in the foreground.' \
      'Defaults: 127.0.0.1:9000, $XDG_DATA_HOME/apds (or ~/.local/share/apds),' \
      'and wss://apds.anproto.com. Override with APDS_HOST, APDS_PORT,' \
      'APDS_DATA_DIR, and APDS_PEER (empty means offline).' \
      'Set APDS_GIT_REPOS to comma-separated full repo hashes for local Git HTTP.'
    exit 0 ;;
  '') ;;
  *) printf '%s\n' 'Usage: sh bootstrap/full-node.sh [--help]' >&2; exit 2 ;;
esac
[ "$#" -le 1 ] || exit 2
for name in node npm git; do
  command -v "$name" >/dev/null || { printf '%s is required.\n' "$name" >&2; exit 1; }
done
node -e 'if (+process.versions.node.split(".")[0] < 22) { console.error("Node.js 22 or later is required."); process.exit(1) }'

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
umask 077
: "${APDS_DATA_DIR:=${XDG_DATA_HOME:-$HOME/.local/share}/apds}"
mkdir -p -- "$APDS_DATA_DIR"
APDS_DATA_DIR=$(CDPATH= cd -- "$APDS_DATA_DIR" && pwd)
: "${APDS_PEER=wss://apds.anproto.com}"
if [ -n "${APDS_GIT_REPOS-}" ]; then
  : "${APDS_SERVE_GIT_CLONES=1}"
  export APDS_SERVE_GIT_CLONES
fi
export APDS_DATA_DIR APDS_PEER

cd "$root"
npm ci --omit=optional --ignore-scripts --prefer-offline --no-audit --no-fund
exec node serve-node.mjs
