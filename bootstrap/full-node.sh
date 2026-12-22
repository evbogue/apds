#!/bin/sh
set -eu

case "${1-}" in
  --help|-h)
    printf '%s\n' 'Usage: sh bootstrap/full-node.sh' \
      'Install locked APDS dependencies and start a local relay in the foreground.' \
      'Defaults: 127.0.0.1:9000, $XDG_DATA_HOME/apds (or ~/.local/share/apds),' \
      'and wss://apds.anproto.com. Override with APDS_HOST, APDS_PORT,' \
      'APDS_DATA_DIR, and APDS_PEER (empty means offline). The peer is' \
      'asked for complete records on connect and every APDS_REPLICATE_MS' \
      '(default 30000; 0 disables) through the shared /records/sync API.' \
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
# Enable Node's built-in proxy handling only for the relay. Respect explicit opt-outs.
if [ -n "$APDS_PEER" ] && [ -n "${https_proxy-}${HTTPS_PROXY-}${http_proxy-}${HTTP_PROXY-}" ] && [ "${NODE_USE_ENV_PROXY-1}" = 1 ]; then
  if node --use-env-proxy -e '' 2>/dev/null; then
    echo '[peer] Using Node environment proxy settings (including NO_PROXY)'
    export NODE_USE_ENV_PROXY=1
  else
    echo '[peer] This Node version lacks --use-env-proxy. Upgrade Node for automatic proxy support.' >&2
  fi
fi
exec node serve-node.mjs
