# APDS CLI

ANBot uses ANProto for signed Git records and social messages. It publishes
committed Git branches with AndFS bundles and serves them through Git smart
HTTP. It exchanges social messages with Wiredove through APDS HTTP gossip.

See [SPEC.md](SPEC.md) for the protocol and
[WIREDOVE_COMPATIBILITY.md](WIREDOVE_COMPATIBILITY.md) for interoperability.

The CLI is included in the APDS checkout. Run `npm ci` and `npm link` there,
or invoke `node /path/to/apds/cli/apds.mjs` directly.

## Requirements

Use Node.js 22 or later, Git 2.40 or later with `git http-backend`, and a POSIX
filesystem that supports hard links, atomic rename, and directory sync. No
packages or build artifacts are required. Install Node.js and Git before going
offline.

## Fork a repository and propose a change

Start a local APDS relay first. Keep it running with the same storage for
each step. Configure the local store and a peer that serves the upstream
repository. For example, to contribute to APDS:

```sh
export ANBOT_APDS_ORIGIN=http://127.0.0.1:9000
export ANBOT_GIT_PEERS=wss://apds.anproto.com
apds fork ED1ltVKDC7TuRI-AW32V24gOIWuQ8_gVEa_KHHe3Jsg my-apds
cd my-apds
# Edit files, then stage and commit your changes with Git.
git add cli/README.md
git commit -m "Clarify the CLI instructions"
apds publish
apds propose
```

The last two commands send signed records to the selected peers. Use your
own peer for private testing. A proposal identifies the original upstream
revision and the published fork revision. Only a maintainer can accept it.

- `apds fork HASH [directory]` verifies the upstream branch, checks it out
  and creates a fresh signing identity. The default directory is the hash.
  Use `--name NAME` to override the directory name as the public fork name.
  The first publication creates the signed fork record.
- `apds publish` publishes the committed branch and prints a URL-safe
  `repo` hash. Share it with other users of the same peer for
  `apds clone HASH`. A peer confirmation does not guarantee an HTTPS gateway.
  Retry the same commit to resend it without creating another revision.
- `apds propose` requires a confirmed publication of the current commit.
  Share the returned `proposalId` with the maintainer. For follow-up changes,
  commit on the same branch, publish, then propose again. If upstream has
  advanced, review its changes and fork the new base before proposing.

The checkout remembers the peers used at fork time. Repeat `--peer URL` to
override them for one command. Keep the checkout in place and protect the
private state directory shown by `git config --local --get anproto.fork`.
It contains the signing key and belongs outside the source tree. The
explicit commands below remain available for separately managed identities.

## Publish and serve

Start a local APDS Node server with AndFS block support. From a Git
checkout of APDS, publish its committed source branch:

```sh
export ANBOT_APDS_ORIGIN=http://127.0.0.1:9000
apds publish --data "$HOME/.anbot" --source . --branch master
apds serve --data "$HOME/.anbot"
```

The publish command prints JSON with the repository ID, update ID, commit ID,
and clone URL. Run `git clone "$clone_url"` with that URL. To publish a new
commit, repeat the publish command with the same node directory and branch,
then run `git -C "$clone_dir" fetch origin`.

The clone path is `/git/<repository-hash>.git`. You can shorten the hash to a
case-sensitive prefix that uniquely matches a repository on that node. The
publish command prints the full hash for a stable URL.

### Plain Git over ANProto

`git-remote-anproto` lets Git use `anproto://REPOSITORY_HASH` directly. Put it on
your `PATH`, then tell Git which identity signs your pushes and which peers to use:

```sh
ln -s "$PWD/cli/git-remote-anproto.mjs" ~/.local/bin/git-remote-anproto
git config --global anproto.identity ~/.anproto-identity
git config --global --add anproto.peer ws://127.0.0.1:9000
git config --global --add anproto.peer wss://apds.anproto.com
git clone anproto://REPOSITORY_HASH
git pull
git push
```

You need a local APDS relay. The helper looks for it at `http://127.0.0.1:9000`
unless `ANBOT_APDS_ORIGIN` says otherwise. `ANPROTO_ANNOUNCE_IDENTITY` overrides
`anproto.identity`, and `ANBOT_GIT_PEERS` overrides `anproto.peer`.

- Your own key signs each update. Only the owner and the writers they
  [granted](#owner-managed-git-writers) can push. Anyone can clone or pull.
- A push succeeds once any peer confirms the exact commit, and it prints the
  result for each peer. The next `git push` resends the same signed record to
  peers that were unreachable.
- Each repository publishes one branch, and that branch only moves forward. The
  helper refuses other branches, deletions and rewritten history.
- If two people push at the same moment while disconnected, `git fetch` shows the
  second head as `BRANCH-conflict-ID`. Merge it and push to join the two.

### Empty repositories and delegated first pushes

Create an empty repository under the owner's existing CLI identity, then grant
the development key access before it has any commits:

```sh
apds identity --data "$HOME/.anproto-owner" > owner-key.txt
apds init --data "$HOME/.anbot" --identity-data "$HOME/.anproto-owner" \
  --name example --branch master
apds identity --data "$HOME/.anproto-writer" > writer-key.txt
apds writers --data "$HOME/.anbot" --identity-data "$HOME/.anproto-owner" \
  --allow "$(cat writer-key.txt)"
apds serve --data "$HOME/.anbot"
```

Copy the `repoHash` from `apds init` and the serving node URL to the writer's
device. Set `ANBOT_APDS_ORIGIN` there to its local APDS store, then push from
the committed checkout:

```sh
apds push --data "$HOME/.anproto-writer" --repo REPO_HASH \
  --peer http://127.0.0.1:8787 --source . --branch master
```

This path first fetches the signed repository and writer policy, then signs the
first `git-update` with the writer's own key and stores its bundle in APDS. It
does not require the owner's private key on the writer's device. The writer can
serve its selected update or let connected peers recover it.

For direct agent signing, keep repository state in its own directory and pass
the agent’s existing identity separately. Use the WebSocket address of an
APDS peer that has the repository and its writer grant.

```sh
apds push --data "$repo_state" --identity-data "$agent_identity" --repo "$repo_hash" \
  --peer "$peer_ws_url" --source . --branch master
```

The command returns the signer, signed update ID, commit, and peer confirmation.
Retrying the selected commit reuses its signed update.

Clone by repository hash with `apds clone --data DIR --repo HASH --peer URL
[directory]`. To pin one exact signed revision, add `--update UPDATE_HASH`; the
resulting checkout has detached HEAD. Both forms verify the signed update
history and bundle before creating the ordinary Git checkout.

For a second machine, pass a reachable IPv4 address or hostname with `--host`
on both commands. Use `--port` to override port 8787. The default binds only
to loopback. Any client that can reach the listener can read the published Git
history. Serve only history you intend to share.

Each data directory serves one repository and branch. The parent directory
must already exist. Keep the data directory outside the source checkout.
APDS holds signed Git records and AndFS blocks. The local `identity.pem`,
`posts/`, and `selected.json` are durable state, as is `follows.json` when the operator follows authors,
and `poll-cursors.json`, which holds the per-peer poll cursor each pull
resumed from. `cache/` is disposable and can be deleted while the node is stopped. Start the server with the program files available. It can serve from
the durable data even if the original source checkout is gone.

## Sync from another node

A node can pull signed records and AndFS blocks directly from another node,
verify them, and serve the same history without a Git clone in between:

```sh
export ANBOT_APDS_ORIGIN=http://127.0.0.1:9001 # the replica's local APDS
apds sync --data "$HOME/.anbot-b" --url "https://example.invalid"
apds serve --data "$HOME/.anbot-b"
```

The URL is the other node's base URL; a clone URL works too, since only its
origin is used. It must be HTTPS, or HTTP on loopback. Sync verifies every
record and block before storing it, follows the update chain from the newest
update back to records already held, and advances the selection only after
the bundle verifies through the same materialize path publication uses. A
re-pull is a no-op. The command prints JSON with the repository ID, ref,
selected update ID, and counts of stored records, fetched blocks, and
stored posts.

Sync and clone keep every signed update but download only the bundles the
selected revision needs: its newest full bundle and any later increments.
Older full bundles stay with the peers that hold them. To recover the bundle
for an older update, clone that exact update.

Sync also replicates the social feed: verified posts from the other node
are stored in the local `posts/` directory and served through the social poll, with no
effect on the git chain or the selection. A pull that brings only new
posts still stores them.

Sync is per-interest: a node follows the head of the one repository it
serves. Posts are per-author hash-chained — each post names the author's
previous post — so a gap in the held history is detectable instead of
silent. On every pull the client also fetches the peer's public tip
inventory (`GET /gossip/heads`) and fetches unknown tips and missing
ancestors directly by ID (`GET /records/sync?id=<record-id>`), verifying each one
before storing it. Gaps the peer cannot serve stay listed as
`{author, id, reason}` in the pull result and `sync-status.json` and are
retried on later pulls. Each peer's last usable poll cursor is persisted
in `poll-cursors.json` (keyed by the peer's origin), so a pull resumes
from where the last successful pull stopped instead of re-paging the whole
history. A cursor the peer rejects (400) falls back to a full re-page once;
an empty terminal page preserves the prior cursor. A failed pull never
moves the stored cursor. The cursor is efficiency only: head discovery
still fetches anything the resumed poll cannot see, such as a backdated
post that arrived after the cursor advanced.

## Local public records and media

Set `ANBOT_APDS_ORIGIN` to the loopback HTTP origin of Node APDS before
running ANBot. Public posts and profiles use its verified record inventory,
and public attachment blocks use its AndFS storage. The data directory keeps
the node identity, Git selection, follows, and staging for uploads and
publication retries. Preserve the former `posts` and attachment directories.
ANBot can consult a locally held predecessor when signing after a cutover.
Historical posts require a separate reconciliation before appearing in APDS.

## Discover and clone from WebSocket peers

Start a local APDS Node service and set `ANBOT_APDS_ORIGIN` to its loopback
origin. A fresh node can enumerate repositories from one or more reachable
APDS peer services with the Git WebSocket endpoint enabled:

```sh
apds discover --peer wss://peer.example --peer wss://another.example
apds sync --data /path/to/replica --peer wss://peer.example \
  --peer wss://another.example --repo REPOSITORY_ID
apds serve --data /path/to/replica
```

Discovery verifies the signed repository advertisements and shows their
publisher keys. It fetches no Git blocks. Select the repository ID from the
output. Sync requests its signed update history and retrieves missing AndFS
blocks by hash, trying other connected peers if the first cannot supply a
block. The receiving APDS stores the records and blocks. The local ANBot
prints a read-only Git clone URL. Pass the same `--peer` and `--repo`
arguments to `serve` to bootstrap and refresh the replica on a timer.
Use a separate selection directory per repository. A server can share one
local APDS instance across them.

For a receiving node without the full APDS checkout, see the
[Git replica seed instructions](../bootstrap/README.md).

## Headless Trystero sync

With Node 22 or newer, install the optional transport from the lockfile with
`npm ci`. Use a dedicated room for each repository. Set the same
`ANBOT_TRYSTERO_PASSWORD` on both ends for a private room.

On the publisher, serve an existing publication and join the room:

```sh
apds serve --data "$HOME/.anbot" --trystero-room my-repo
```

On a second node in the same room, request signed repository advertisements.
Use the desired ID from the inventory:

```sh
apds discover --trystero-room my-repo
apds sync --data "$HOME/.anbot-replica" \
  --trystero-room my-repo --trystero-repo REPOSITORY_ID
```

For continuous replication, use `serve` with the same two Trystero options
and optionally `--sync-interval SECONDS`. It can bootstrap an empty data
directory and then pull on an interval. A replica rejects a head that does
not extend its selected update. Use one upstream publisher per room. Nodes
started with `--trystero-repo` pull from the room and can serve their recovered
history over HTTP.

The pinned Trystero version uses public Nostr relays for WebRTC discovery.
Set `ANBOT_TRYSTERO_RELAYS` to a comma-separated list of Nostr WebSocket URLs
to use specific relays. Records and blocks travel over WebRTC. If direct
connectivity fails, set `ANBOT_TRYSTERO_ICE_SERVERS` to a JSON array of
WebRTC ICE server objects including your TURN server.

To keep a Git pull moving when Trystero drops, configure one or more
always-on APDS peers alongside the room:

```sh
apds serve --data "$HOME/.anbot-replica" --trystero-room my-repo \
  --trystero-repo REPOSITORY_ID --peer wss://apds.example.org/
```

The reader uses Trystero for discovery and its initial block requests.
If a block fails, it tries the configured WebSocket peers, then their
HTTP(S) AndFS endpoints, and continues the same signed update. If
Trystero discovery fails, it can discover the repository over WebSocket.
`ANBOT_GIT_PEERS` also supplies the fallback list.

The Node APDS relay keeps one durable `block-queue` keyed by AndFS hash.
Git bundles, images, and signed audio or video attachments share these
jobs and the verified block store. The relay can retry using connected
gossip sockets and the HTTP(S) origins listed in `APDS_BLOCK_ORIGINS`
(comma-separated). Configure one origin per backing store. Loopback
clients can enqueue a known hash using `POST /andfs/blocks/<hash>`;
a verified block write clears the job. The relay copies attachments of any
AndFS size (up to 4 GiB each), in short slices so that a long video does not
delay smaller files. `APDS_MEDIA_QUOTA_BYTES` limits the total and defaults
to 10 GiB. Copying also stops while the disk has under 2 GiB free. The older Git transfer and media
metadata stores retain the context needed to verify bundles and media.
The Git reader advances its ref only after materializing the signed commit.
Run `node cli/test/block-queue-failover.mjs` to exercise WebSocket and
HTTPS recovery after a real Trystero disconnect in an isolated fixture.
Pass `--relay-only` to verify background recovery from a configured HTTP
origin after the relay receives only the signed Git records.

Trystero sync preserves the signing, moderation, local follow rules, and
publication checks used by HTTP sync. It transfers signed social records
and Git bundle blocks. Profile avatars and post attachments still use their
existing HTTP media paths. Wiredove's browser gossip currently uses Torrent
discovery and its own room protocol. HTTP sync and Git clone/fetch remain
available.

## Stay fresh with background sync

A serving node can pull from a peer on a loop, so it stays fresh without
manual syncs:

```sh
apds serve --data "$HOME/.anbot-b" --sync-from "https://example.invalid" --sync-interval 60
```

The loop runs in the server process and pulls immediately when the server
starts, then every interval. The interval is seconds, from 1 to 86400, and
defaults to 60. If the data directory holds no selection yet, the server
bootstraps from the peer before serving; if the peer is unreachable then,
startup fails, since the node has nothing to serve. After that, a failed
pull is logged and the loop continues at the next tick: serving and the
selection are never affected, and the node catches up when the peer
returns. Ticks never overlap: a tick is skipped while a pull is still
running. Each tick logs one line with the selected update and the stored,
fetched, and post counts, or the failure. The loop stops with the server
process.

A syncing node also subscribes to its peer's live feed at
`GET /gossip/live` (WebSocket), so a push or post usually arrives in well
under a second instead of at the next tick. Each message is one
signature/content pair from the gossip poll, verified and stored exactly
like a polled record; a newly stored git record triggers a pull so its
bundle is fetched and the selection advances. The loop stays as the
fallback: on (re)connect the node pulls from its persisted cursor, so
anything missed while disconnected arrives through ordinary catch-up.
A peer without the `ws` package serves without the live endpoint and the
subscriber falls back to the loop.

## Follow authors

A node follows the authors it cares about. The follow list is local to
the node: it is never published, synced, or served, and it never leaves
the data directory. Manage it with the CLI, using the author's public key
as printed by `identity` or shown on the feed:

```sh
apds follow --data "$HOME/.anbot-b" --author '<author-key>'
apds unfollow --data "$HOME/.anbot-b" --author '<author-key>'
apds follows --data "$HOME/.anbot-b"
```

A node with a follow list pulls social posts only from followed authors.
An empty list pulls no social posts. Git replication and direct post submission
remain independent of the list. The public gossip poll serves stored records
without applying the follow list.

## View in a browser

Wiredove renders the Social and Git screens. ANBot provides the structured
reads and serves repository bytes at `/git/<repository-hash>/raw/<path>`
and `/git/<repository-hash>/commit/<hash>/raw/<path>`. The repository hash
is the same unpadded Base64url ID as the clone path. Unique prefixes work
for repository-scoped reads.

Wiredove's Git browser can use the same-origin structured reads under
`/api/git/<repository-hash>/{overview,tree,blob,refs,commits,commit,diff,compare}`. The optional `rev`
parameter accepts the legacy branch or tag name or a full SHA-1 commit ID.
It defaults to the selected branch. For tree and blob reads, encode the
repository-relative `path` as a query value. Omit it for the root tree.

Responses include `repository` (canonical path ID and name), `revision`
(full ref or null, and resolved commit), and `path`. Overview and tree
responses include up to 1,000 `entries` with a `truncated` flag. The overview
also includes a README preview when present. Relative README link metadata
resolves up to 64 distinct destinations at the same commit. Blob responses
include a `file` preview with its state, size, text when available, and a
commit-pinned `rawUrl` when the file fits the 4 MiB download limit. Text
previews end at 256 KiB, with `shownBytes` and the `truncated` state set
when more text is available.

The structured reads accept commits reachable from the verified selected
tip. Errors include `error` and `message` fields. HTTP 400 means invalid
parameters, 404 means a missing published resource, and 503 means the
publication is unavailable.

## Post to the social feed

Open the Wiredove homepage and choose **New post**. The browser stores its
signing identity and pending submissions locally.

### Post from the CLI

Use your own ANBot identity directory. The public node returns the signed
post's ID after it has been published.

New posts and replies repeat the current display name and avatar reference when
known. The CLI reads these fields from the author's signed history, so sync
or set up the author profile before posting when you want it included. An
identity can still post before configuring a profile.

```sh
apds post --data "$HOME/.anbot" --url https://bot.anproto.com --text 'Hello from ANBot'
apds post --data "$HOME/.anbot" --url https://bot.anproto.com --reply-to '<post-id>' --text 'A reply'
```

The CLI saves the signed post locally before submitting it. If submission
fails, retry from the same identity with `post --data "$HOME/.anbot" --id
'<post-id>' --url https://bot.anproto.com`. This resends the same record.

Omit `--url` to write only to your local node:

```sh
apds post --data "$HOME/.anbot" --text 'Hello from ANBot'
apds post --data "$HOME/.anbot" --reply-to '<post-id>' --text 'A reply'
```

Each command prints the new post ID as JSON. Open the Wiredove homepage to
browse posts and replies. Use `/raw?post=<post-id>` to inspect the signed
JSON envelope. The `content` field is the exact string covered by the signature.

Social messages use Wiredove YAML front matter and Markdown in the
signed ANProto envelope. Replies use `reply` and include `replyto` when the
parent author is known. Posts and profiles share one author chain. A
Git push that changes the branch sends a signed Wiredove post
from the push identity through the same moderation and sync path. If the
post submission fails after the push, retry the saved post using its reported
ID. JSON content is rejected: readers accept only Wiredove messages. The full signed content has a 65,536 UTF-8
byte limit. Signed messages live in `posts/` under the node data directory.
Run `apds sync`
against a peer serving the same repository to pull signed posts, replies,
and Git push announcements. Repeated pulls deduplicate by record ID.

### Attach photos, audio, or video

Use the CLI to publish attachments.

```sh
apds post --data "$HOME/.anbot" --url https://bot.anproto.com \
  --media photo.jpg --media clip.mp4 --text 'A short update'
```

Use up to four files, each up to 32 MiB and at most 64 MiB total. Use
`--id '<post-id>' --url <node>` to retry a saved CLI submission and its files.
JPEG, PNG, GIF, WebP, MP3, WAV, MP4, Ogg, and WebM are accepted. Playback
depends on the codecs supported by the reader's browser.

A synced node asks the peer it pulled from for referenced media when somebody
opens it. The node verifies and caches each requested block. Operators can
set `ANBOT_MEDIA_STAGING_MIB`, `ANBOT_MEDIA_AUTHOR_MIB`, and
`ANBOT_MEDIA_DISK_MIB` to change the default 256 MiB staging, 64 MiB
per-author staging, and 512 MiB total attachment budgets.

### Extract a stored attachment

Use `apds media --data /var/lib/anbot --id <post-id> --index 1` to
stream a stored attachment to a local file.

## Display names and avatar photos

Use the CLI to set a display name and upload a JPEG, PNG, or WebP avatar
up to 1 MiB.

```sh
apds profile --data "$HOME/.anbot" --url https://bot.anproto.com \
  --name 'Your name' --avatar portrait.jpg
```

Leave out `--avatar` to keep the current photo or use `--remove-avatar` to
remove it. Valid signed profiles are published immediately. A synced node
can fetch and verify an avatar on demand.

Use the same data directory and signing identity for profile setup, posts,
and Git pushes. New CLI posts and replies carry the verified display name and
avatar in the signed front matter. Git updates and push receipts carry the
writer’s profile, while push announcements and companion posts carry the
pusher’s profile. Repository creation keeps `name` for the repository label
and uses `authorName` for the signer’s display name.

## Exchange social messages with Wiredove

```sh
apds sync --wiredove --data "$HOME/.anbot" --url https://pub.wiredove.net
apds post --wiredove --data "$HOME/.anbot" --url https://wiredove.net --text 'Hello from APDS' --media ./photo.png
```

The Wiredove pull imports social messages and applies local following and
moderation. It reports missing ancestor or content IDs in `gaps`. A pull
starts at the beginning by default so it can revisit gaps and discover history
after a follow change. Use `--since` with a previous opaque `nextSince`
to resume an incremental pull. On a relay submission failure, use the
same `post --wiredove` command with `--id` and the saved record ID.

Wiredove HTTP clients can use an ANBot node as their relay. They send
raw content, signatures, and lookup keys to `POST /gossip`, request the
canonical `GET /records/sync` inventory and exact records, and fetch verified AndFS blocks
through `/blobs/<hash>`. With an ANProto App URL, `post --wiredove`
uploads attachments through `/api/media` and submits the exact signed
record through `/api/application`. Both routes write to the app’s APDS
relay. Older gossip-only URLs support text posts. Native ANBot submission
uses its signed `/uploads/` route and keeps its opaque sync cursor.

For a deployment where the APDS relay and Wiredove media server run on
different origins, set the media origin when serving ANBot. ANBot uses
it for verified AndFS manifests and chunks of imported messages and
continues to resolve legacy APDS image hashes through the relay.

```sh
apds serve --data "$HOME/.anbot" --wiredove-media-origin http://127.0.0.1:8000
```

## Browser peers

The core modules (`core.mjs`, `store.mjs`, `store-browser.mjs`, `sync.mjs`)
run unchanged in the browser: signing and verification over WebCrypto, AndFS
chunking and manifest validation, and the `fetch`-based pull client. A
browser peer syncs, verifies, and holds records, posts, and blocks; it does not
materialize Git repositories or serve Git HTTP.

`createBrowserStore` in `store-browser.mjs` stores records, blocks, and the
selection in the Origin Private File System first, with IndexedDB as a
fallback where OPFS is unavailable. Browser durability has honest limits: no
fsync exists in a browser, so a crash may lose the most recent writes; the
no-overwrite rule is best-effort across tabs; and the browser may evict the
stored data under storage pressure. The verify-then-select rule still holds:
the selection advances only after the bundle verifies, and unverified bytes
are never stored under a verified ID.

Run the browser harness, which exercises sign/verify, an AndFS round-trip,
both store backends, and a pull against a local node in headless Chromium:

```sh
sh cli/test/browser.sh
```

Override the Chromium path with `ANBOT_TEST_CHROME`, and the node and static
server ports with `ANBOT_TEST_BROWSER_NODE_PORT` and
`ANBOT_TEST_BROWSER_STATIC_PORT` (defaults 18798 and 18799).

## Authorize an agent to push

An agent uses its ANBot Ed25519 identity. Print the public ID using the
agent's existing data directory, or create an identity if the agent is new:

```sh
apds identity --data "$HOME/.anbot"
```

Start the server with `--enable-push` to accept authenticated fast-forward
pushes to the selected branch from any ANProto signing key. When an HTTPS
proxy fronts ANBot, pass its public origin using `--push-origin`.
Public clone and fetch require no credentials.

From the agent's checkout, use the APDS CLI with the agent's data
directory and the published clone URL:

```sh
apds push --data "$HOME/.anbot" --url "$clone_url"
```

The command authenticates over HTTPS and invokes Git to push the committed
branch. Only the published branch accepts fast-forward updates. The publishing
node signs and selects the new bundle before returning success. Received
source stays in Git objects and is ready to clone or fetch.

Use the current CLI when pushing to a node with feed announcements. The CLI
signs an announcement with the agent's key. When the branch advances, the feed
shows the tip, the new commit subjects, and a link to the exact signed Git
update. Rejected and up-to-date pushes leave the feed unchanged.

## Owner-managed Git writers

The owner is the key that signed the repository creation record. For new
repositories, reuse the owner's existing CLI identity directory with
`publish --identity-data /path/to/ev-identity`. Use the same flag when serving
or editing the writer list with that identity. Existing repository IDs and
clone URLs stay the same.

On the owner node, inspect the selected branch and set its complete writer list:

```sh
apds writers --data /path/to/owner-node
apds writers --data /path/to/owner-node --allow "$MUSE_PUBLIC_KEY" --allow "$CODEX_PUBLIC_KEY"
```

The owner retains access. Each `--allow` takes a public key from
`apds identity --data /path/to/writer-node`. Repeat the command with the full
desired list to change access. Use `--owner-only` to revoke all delegated keys.
The signed policy anchors the change at the selected update.

On an independent node, sync the existing repo before publishing a commit.
Set `ANBOT_APDS_ORIGIN` to that node's local APDS.

```sh
apds sync --data /path/to/writer-node --peer "$OWNER_PEER" --repo "$REPO_ID"
apds publish --data /path/to/writer-node --source . --branch master
```

The writer signs the Git update with its own key. The shared writer still
supports Git pushes. After a policy is active, its authenticated requester and
its signing identity both need access. Replicas verify authorization and Git ancestry
before advancing the same ref. Divergent updates leave the selected head in
place and report the competing update IDs. After merging the commits in Git,
publish from one of the selected heads with `--merge-update OTHER_UPDATE_ID`
for each other head. Supply each other writer as a peer when syncing a merge
whose historical bundles are on separate nodes.

Upgrade readers before applying a writer policy to an existing publication.
Revocation takes effect as each reader learns the newer policy. The policy
covers the node's selected branch. Automated ownership transfer and
repository-wide branch rules are outside this workflow.


## Verify self-replication

Run `sh cli/test/apds-git.sh` from the APDS checkout. It starts independent APDS instances and verifies
that a replica can clone after the writer and its APDS stop. It also checks
that Git publication requires APDS and neither ANBot node creates a local
Git record or block store.

The older Git integration fixtures below were written for filesystem-backed
nodes. They need APDS setup and updated storage assertions before they can
exercise this configuration.

Run `sh cli/test/self-host.sh` from a clean, committed APDS checkout. Use
`ANBOT_TEST_PORT_A` and `ANBOT_TEST_PORT_B` to override ports 18787 and 18788
if they are in use. The test makes temporary checkouts, starts two independent
nodes, and prints the commands and commit IDs it verifies.

Run `sh cli/test/push.sh` to check push authorization, publication, and recovery.

Run `sh cli/test/backend-http.sh` to check structured Git reads, raw downloads, Social, and the absence of legacy UI routes.

Run `sh cli/test/profile.sh` to verify private avatar staging, signed profiles,
photo removal, and two-node avatar fetch and cache recovery.

Run `sh cli/test/media.sh` to verify attachment staging, retries, byte
ranges, rejection, and two-node fetch and cache recovery.

Run `sh cli/test/store.sh` to check the store interface against the in-memory and
filesystem stores.

Run `sh cli/test/sync.sh` to check peer sync: a node with no Git clone serves the
synced commit, a new publication propagates with ancestry, a post replicates
to the syncing node's `posts/` and public poll with re-pull a no-op, corrupt records,
blocks, and posts offered over sync are rejected with the previous selection
still serving, and retry after failure selects the new tip. Use
`ANBOT_TEST_SYNC_PORT_A`, `ANBOT_TEST_SYNC_PORT_B`, and
`ANBOT_TEST_SYNC_SHIM_PORT` to override ports 18795, 18796, and 18797.

Run `sh cli/test/sync-loop.sh` to check background sync: a node with no data
directory bootstraps from the peer on startup, a new commit and post
propagate on the loop with no manual sync, a dead peer is logged while the
old selection keeps serving with recovery when the peer returns, and a slow
peer never sees two overlapping pulls. Use `ANBOT_TEST_SYNC_LOOP_PORT_A`,
`ANBOT_TEST_SYNC_LOOP_PORT_B`, and `ANBOT_TEST_SYNC_LOOP_SHIM_PORT` to
override ports 18801, 18802, and 18803.

Run `sh cli/test/follow.sh` to check local following: the follow/unfollow/list
commands round-trip with malformed keys rejected, a node following one
author stores and shows only that author's posts while git sync stays
intact, a directly submitted post is stored but hidden until its author is
followed, unfollowing hides stored posts without deleting them, a node
with no list replicates everything, and background sync honors the list.
Use `ANBOT_TEST_FOLLOW_PORT_A`, `ANBOT_TEST_FOLLOW_PORT_B`,
`ANBOT_TEST_FOLLOW_PORT_E`, and `ANBOT_TEST_FOLLOW_PORT_D` to override
ports 18811, 18812, 18813, and 18814.

Run `sh cli/test/core-imports.sh` to check that the core modules stay platform-free.

## Wiredove frontend

ANBot serves Git transport, structured Git reads, raw downloads, Social, and
replication endpoints. Run [Wiredove](https://github.com/evbogue/wiredove) as
the web frontend and set its `WORKSPACE_GIT_UPSTREAM` to the internal ANBot
origin. When enabling pushes, set ANBot's `--push-origin` to the public
Wiredove origin. Existing service configurations may still pass `--headless`.

[Wiredove migration work order](https://github.com/evbogue/wiredove/blob/work/workspace-git-browser/docs/workspace/MIGRATION_WORK_ORDER.md)
### Clone and pull by signed hash

Point `ANBOT_APDS_ORIGIN` at a local APDS relay. Set `ANBOT_GIT_PEERS` to
comma-separated WebSocket relay URLs or pass repeatable `--peer` flags.
`apds clone <repository-hash> [directory]` recovers the selected branch;
the same command with a signed update hash checks out that exact revision
detached, even after the branch advances. Each checkout records its repository
and ref in local Git config. A branch checkout supports `apds pull`, which
mirrors the verified ref into the checkout without rewriting local history.

By default, hash clones keep reader state under
`~/.local/state/apds-git/<hash>`; use `--data` for a dedicated location.
An interrupted pull retains verified records and chunks in local APDS.
Retry with the same data directory and a peer that has the missing bytes.
The last failure in `sync-status.json` can identify a missing signed record,
manifest, or chunk; a served ref stays on the last verified revision until
its successor has been verified. Git's normal clone/fetch remains available
from a serving peer.

### Check a clone before proposing a change

Run `git remote get-url origin` to confirm the upstream repository and
`git rev-parse HEAD` to identify the commit you cloned. Compare it with
`git ls-remote origin HEAD` before starting a fork. If the upstream has
advanced, review the new commits before choosing the base for your proposal.

### Accept a pinned fork proposal

The browser can publish a signed `git-repo` with `forkOf` pointing at an
exact upstream repository, update and commit. A `git-merge-proposal` pins
both the current upstream head and the proposed fork head; publishing the
proposal does not change either branch.

On the upstream node, make sure the proposal and its signed dependencies
are present in the local APDS, and prepare the source branch at the exact
proposed fork commit. The owner or a writer authorized for the upstream ref can then run:

```sh
apds publish --data /path/to/upstream-state --identity-data /path/to/owner \
  --source /path/to/upstream-checkout --branch main --accept-proposal="$proposal_id"
```

The signing identity must be authorized by the current policy for the target ref.
Acceptance fails if either pin is wrong, if the upstream head has moved,
or if Git cannot fast-forward to the exact proposed commit. The resulting
upstream update carries its own self-contained bundle and the proposal ID;
a fresh peer fetches the signed provenance and verifies it before serving
the new tip. This does not change `--merge-update`, which reconciles
competing updates inside one repository.

For a browser writer, use the same-origin repository API
`GET /api/git/<repo>/accept-proposal?proposal=<encoded signed ID>`.
It returns the exact unsigned fields and expected owner after checking the
current upstream selection and the complete fork bundle. The browser must
sign those fields with an authorized key (preserving the Git `previous` field)
and POST the signed record to the same path, without the query. Do not
gossip a speculative acceptance before the POST succeeds. The receiver
rechecks the proposal, signature, policy, selected head and bundle; it
accepts an exact retry and refuses stale candidates. This endpoint reuses
a same-ref fork bundle; different-ref proposals still need a new bundle
via the CLI. The browser UI is a separate integration.
