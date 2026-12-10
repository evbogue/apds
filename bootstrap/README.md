# Bootstrap an APDS Git replica

The seed contains the APDS relay, the APDS CLI, their runtime imports, and the
Node dependency lockfile. The relay stores signed records and verified AndFS
blocks. The CLI pulls a selected publication over a WebSocket peer and serves
read-only Git from the recovered objects. Some shared CLI and relay modules
also implement social operations. They are included because the existing
entry points import them at startup.

## Prepare a seed repository

From a clean APDS source checkout, export a reviewed revision into a new empty
directory. The export uses the paths listed in `seed-files.txt`. It carries
no Git history, credentials, state directories, browser assets, or tests.

```sh
mkdir ../apds-seed
sh bootstrap/export-seed.sh HEAD | tar -xf - -C ../apds-seed
git -C ../apds-seed init -b main
git -C ../apds-seed add .
git -C ../apds-seed commit -m 'Seed APDS Git recovery runtime'
```

## Start a receiving node

Clone the seed repository and install its locked runtime dependency with
Node 22 or newer and npm. Git and its HTTP backend must be installed.

```sh
git clone "$SEED_GIT_URL" apds-seed
cd apds-seed
npm ci --omit=optional
mkdir ../replica-state
```

Disconnect access to the seed remote before recovery. Start the relay and
reader in separate terminals from the seed directory. Use the full published
repository ID from a trusted source, and set `APDS_GIT_PEER` to its peer's
WebSocket URL.

```sh
APDS_DATA_DIR="$PWD/../replica-state/relay" APDS_PORT=9000 node serve-node.mjs
```

```sh
ANBOT_APDS_ORIGIN=http://127.0.0.1:9000 node cli/apds.mjs serve \
  --data "$PWD/../replica-state/reader" --headless \
  --peer "$APDS_GIT_PEER" --repo "$APDS_GIT_REPO_ID"
```

The reader prints its local clone URL. Confirm the expected branch tip with
`git ls-remote`, clone from that URL, then run `git fsck --full` in the clone.
The peer is needed for initial recovery. After recovery the reader can
restart and serve its stored selection while the publisher is offline.
