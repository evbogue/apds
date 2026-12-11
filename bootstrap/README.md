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

## Test a signed update with a missing bundle

From the APDS checkout, run `sh cli/test/apds-git.sh` after installing the
locked dependencies. Set `ANBOT_TEST_APP_REPO` to a built ANProto App checkout
to run the same assertions through its read-only gateway. The test uses
temporary stores and keys on loopback.

The test pushes B from A, temporarily withholds the AndFS manifest from the
peer, and checks that the replica stores the signed update while its Git ref
stays at A. The exact commit read for B returns HTTP 409 with
`error: "pending"` until the manifest is restored and sync succeeds. The test
then stops the writer, restarts the replica with an empty Git cache, and checks
the ref, commit, file contents, and Git object integrity through the gateway.

## Bootstrap a pinned ANProto workspace

A version 1 release manifest has type `anproto-workspace-release`, a release
name in `release`, and four entries in `repositories`. Each entry contains
`path` (one of `anproto`, `apds`, `andfs`, `anproto-app`), the URL-safe
repository ID in `repo`, the publisher's public key in `publisher`, the
full branch `ref`, the signed `updateId`, and the exact Git `commit`. Publisher
keys and signed update IDs use standard padded base64.

Create the release identity separately with `node cli/apds.mjs identity
--data DIRECTORY`. Keep its private key outside the seed and the public
relay. Sign the manifest with:

```sh
node bootstrap/sign-release.mjs "$RELEASE_IDENTITY" release.json > release.signed.json
```

Give the receiver the signed file and the trusted release public key through
the release handoff. On the receiver, clone a seed containing
`bootstrap/workspace.mjs`, install locked dependencies with
`npm ci --omit=optional --ignore-scripts`, and disconnect the seed remote.

```sh
node bootstrap/workspace.mjs --manifest release.signed.json \
  --release-key "$ANPROTO_RELEASE_KEY" --dest anproto-workspace \
  --peer "$ANPROTO_PEER_ONE" --peer "$ANPROTO_PEER_TWO"
```

The runner starts a temporary loopback APDS store, downloads the signed
updates over the Git peer WebSocket endpoint, and materializes the pinned
revisions from verified AndFS blocks. If WebSocket block transfer fails, it
can fetch the same hash from an APDS peer's HTTP AndFS endpoint. It creates ordinary working checkouts
from the verified local repositories and checks their exact commits and Git
object integrity before moving them into the workspace. The destination's
parent must exist. Use a fresh destination for each release.
