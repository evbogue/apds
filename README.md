# APDS 

A personal data server (pds) for ANProto https://anproto.com/

Try it at https://apds.anproto.com/ 

## Quick start: run a full APDS node

With Node.js 22+, npm, and Git:

```sh
git clone https://anproto.com/git/ED1ltVKDC7TuRI-AW32V24gOIWuQ8_gVEa_KHHe3Jsg.git apds &&
sh apds/bootstrap/full-node.sh
```

Already cloned? Run `sh bootstrap/full-node.sh` from the checkout. No existing
PDS or account is required. The script installs locked dependencies, starts
APDS at `http://127.0.0.1:9000`, and connects to `wss://apds.anproto.com`.
See the [bootstrap guide](bootstrap/README.md) for storage, offline startup,
and serving Git clones from local data.

---
MIT

## Shared record synchronization

HTTP catch-up for an APDS node, ANProto App, or CLI starts with
`GET /records/sync`. Each page contains up to 100 exact signed record IDs,
an opaque `cursor`, `more`, and `reset`. Retrieve up to eight envelopes
at a time with repeated `id` parameters on the same route; verify signature,
ID and content hash before storing them. Resume with `cursor`; a reset
replays discovery without discarding previously verified records.

Social posts, image/media references and Git records share this inventory.
`repo=<base64url repository ID>` scopes the **same** inventory to one Git
repository without scanning unrelated records. `recent=1` selects the
last 16 complete records and returns their end cursor for a live bootstrap.
For Git browsing, add `view=git-browser` to the repository query to get
signed repository, writer and update envelopes inline. The cursor counts
the same inventory positions, including skipped feed receipts and proposals.
Pages contain up to 100 records and target 512 KiB, allowing one larger
envelope within the ordinary record limit. Older relays can return an ID
page instead. Verify the envelopes and writer history in either case.

Keep WebSocket gossip and WebRTC gossip as live transports; neither is a
second durable inventory. Signed image and Git references resolve verified
AndFS blocks through `/andfs/blocks/<hash>`. Git authorization and bundle
materialization remain repository-specific, not separate post synchronization.

For author recovery, `GET /gossip/heads/v2?author=<encoded-key>&includeGit=1`
includes signed Git updates alongside social posts. Follow `authorPrevious`
on a Git update and `previous` on a social post. A Git update’s `previous`
tracks its repository history. Omitting the flag keeps social-only discovery.

## Command line

APDS includes the relay and the agent CLI in one Node package. Install
dependencies with `npm ci`, then run `npm link` to put `apds` on your PATH.
You can also run `node cli/apds.mjs` directly from this checkout.
From any enrolled checkout, use `git anproto-status` after linking to
[verify the signed update and mirror refs](cli/README.md#verify-publication-refs).
Add `--json` for automation.

- `APDS_DATA_DIR=/path/to/relay apds relay` starts the Node relay.
- `apds serve --data /path/to/identity` serves a selected Git repository read-only.
- `apds post` and `apds sync` run client-side operations.
- `git clone anproto://REPOSITORY_HASH`, `git pull`, and `git push` move code.

Reuse your existing identity directory and relay configuration. See the
[CLI guide](cli/README.md) for Git, publishing, and replication examples.
For new signed social posts and replies, repeat the author's current display
`name` and avatar `image` reference when known. APDS relays and retries keep
the original signed bytes.

## Relay runtime support

The standalone relay runs on Node 22 or newer. It uses a private directory
for relay state. Private keys and metadata are stored separately
from digest-addressed public content. Existing private keys migrate on first
access; keep a backup of relay state before upgrading. Browser storage uses
the same separation and retains its existing namespace for public content.

Run from the APDS checkout:

```sh
npm ci
APDS_DATA_DIR=/path/to/private/apds-state APDS_PORT=9000 node serve-node.mjs
```

The relay binds to loopback by default. Give each relay its own writable state.

Set `APDS_PEER=wss://relay.example/` to connect to another relay. Configure the
URL on one end of the pair. The connection relays new signed records and handles
missing-blob requests in both directions. The dialer reconnects after
disconnect. Use a verified snapshot to seed historical state.

Run `npm test` to check loopback replication between two relays, missing blobs,
HTTP reads, and a restart.

### Delete requests

Signed records cannot be recalled, but a relay can delete its own copies and
ask readers to do the same. Set `APDS_DELETE_REQUESTS` to a JSON file and
restart the relay:

```json
{ "requests": [{ "reason": "Accidental test posts.", "ids": ["<44-character record ID>"] }] }
```

At startup the relay permanently deletes those records from its store. It
refuses them from gossip, replication and `POST /records` (410) while they
are listed. A body shared with another record is kept, and AndFS media is
never removed. `GET /delete-requests` publishes the list. It has no write
route, and a malformed file stops startup.

The request is advisory. Apps ask their reader first, and other relays keep
their copies unless their operator lists the same IDs. Removing an ID lets
the relay accept the record again from a peer that still has it. Back up any
record you may want to restore.

[`delete-requests.json`](delete-requests.json) lists the test posts
published by accident on December 27, 2026.

## Blob retrieval over HTTP (`blobs.js`)

`createBlobHandler` exposes the local blob store over HTTP so any host
(a relay, a personal server, an agent) can serve blobs by their 44-character
ANProto hash without reimplementing routing, validation, or headers.

Uses only the standard Request and Response (Node 18+, browsers, edge workers), no dependencies:

```js
import { createBlobHandler } from './blobs.js'
import { apds } from './apds.js'

const serveBlob = createBlobHandler({ get: (hash) => apds.get(hash) })

// In a fetch-style handler:
const handle = async (request) => (await serveBlob(request)) ?? new Response('not found', { status: 404 })
```

- `GET /blobs/<hash>` → 200 with the blob bytes, or 404 when unknown.
  Malformed hashes get 400. `HEAD` and `OPTIONS` are supported.
- The handler returns `null` for non-blob paths so hosts can chain it
  with their other routes.
- Responses carry `Access-Control-Allow-Origin: *` and immutable
  cache headers (blobs are content-addressed).
- Content type is sniffed from magic bytes (png/jpeg/gif/webp, else
  text/plain for printable data, else application/octet-stream).
- `handleBlobRequest(urlString, { get, basePath })` offers the same logic
  for hosts not using Fetch API Request/Response objects; `basePath`
  defaults to `/blobs` and is configurable.

### Relay record and blob storage

The relay uses one signed-record commit path for social posts, Git records,
and envelopes received over legacy gossip. Complete submissions check that
the body matches the signed digest before storing it. Gossip may deliver the
signature and body separately. The exact-record inventory serves them once
both are present.

| Write or peer entry point | Callers |
| --- | --- |
| `POST /records` | CLI social and Git storage, ANProto App record gateway |
| `PUT /andfs/blocks/:hash` | CLI Git and attachment storage, ANProto App media uploads |
| `POST /andfs/blocks/:hash` | CLI attachment recovery queue |
| `PUT /andfs/media/:id` | ANProto App media metadata |
| `POST /gossip` | CLI legacy publishing, historical lookups, and relay catch-up |
| WebSocket `/` | ANProto App social peering and relay replication |
| WebSocket `/andfs/peer` | CLI Git transfer and publication |

Historical posts still use the existing record and gossip read routes.
Both legacy APDS blobs and AndFS blocks remain readable at their original
`/blobs/` URLs.

The Node relay uses one AndFS block store and fetch queue for Git bundle
manifests and chunks, image manifests and chunks, and other AndFS attachments.
Legacy APDS blobs remain readable at their original hashes.

### Git peer requests

The Node relay exposes a read-only WebSocket at `/andfs/peer` for ANBot Git
clients. It returns signed repository advertisements and update records
from the APDS log and binary AndFS blocks from the local APDS block store.
It shares the relay listener and uses a separate path from social gossip.
Expose WebSocket upgrades for this path to peers that should be able to
discover and fetch the repositories stored by the relay.

Node APDS peers discover signed Git repositories and recover authorized
updates over ordinary gossip without per-repository configuration. When a
peer receives an update, it requests the manifest and missing AndFS blocks
from its connected peers and verifies the blocks before saving them in APDS.
Admitted Git transfers are persisted in the relay data directory. After restart the relay requests missing blocks from connected peers and reuses verified blocks already on disk. Set `APDS_GIT_REPOS` only when a relay
should restrict its recovery work to selected repository IDs. The log and
storage stay in APDS. ANBot verifies and selects the Git ref separately.

A Node publisher with `APDS_PEER` remembers the ID of the last locally
submitted signed update for each repository, ref and author in `git-outgoing`.
When that connection opens it sends the saved content and signature again.
The receiver requests the bytes it lacks on the regular gossip connection.
No new signed update or social announcement is generated. This is a
reconnect mechanism, not a receipt for remote storage.

For enrolled clone repositories the reader passes the authorized bundle
plan to the shared scheduler when preparation encounters missing bytes.
Two workers pull current chunks independently of historical scans, rotate
between stalled repositories, and reuse verified data after a restart.
A peer with the requested blocks still needs to be online.

Run `node --test test/git-offline-gossip.mjs` to exercise offline publication,
a publisher restart, a backlog, a withheld chunk and a clone after disconnect.
Run `sh test/git-gossip.sh` to verify a new signed update triggers block replication
over a normal APDS gossip connection.

### Public Git clones from local APDS

Set `APDS_SERVE_GIT_CLONES=1` and list the full public repository IDs in
`APDS_GIT_REPOS` on one Node relay. Route only the read-only smart HTTP
endpoints for `/git/<repo-hash>.git` to that relay, preserving the query string
and the `Git-Protocol` header. The URL identifies the repository by its full
base64url hash; no repository slug or separate port is needed.

After a restart the relay verifies each listed repository again before serving it.
Until then its clone URL returns `503` with `Retry-After`. On a small server this
can take about a minute, so retry before treating a new release as broken.

The relay replicates signed updates and missing bundle blobs in the background.
A single serialized job prepares and verifies local bare Git repositories.
Clone and fetch only use those prepared copies; they never contact upstream.
A new repository returns 503 until ready; a newer incomplete update with the
same writer policy leaves the previous complete tip available. Conflicting tips
return 409. The same prepared snapshots serve loopback GET and HEAD requests to
`/api/git/<repo-hash>/<view>` and `/git/<repo-hash>/raw/<path>`. Route app
reads to this relay. No extra reader or sync timer is needed for each repository.
A signed revision waiting for blocks returns 409 pending. Keep the dedicated
bootstrap reader for APDS and leave authenticated writes on the writer.
The opt-in clone gateway does not accept pushes.

Run `node --test test/local-git-clones.mjs` for real clones and fetches against
two repo hashes, including a missing bundle manifest and an offline restart.

### Node application storage

- `GET /records/sync` lists IDs of complete public records (posts, image
  references, and Git records). Pass the opaque `cursor` back as `cursor`
  to continue; if `reset` is true, replay and deduplicate by ID. Request
  exact envelopes with repeated `id` parameters (up to eight). Readers must
  verify signatures and content hashes before admission. A Git repository
  can optionally restrict discovery via `repo=<repo-hash>` without changing
  the envelope or AndFS block protocol. The old numeric inventory and
  poll routes are retired.
- `POST /records` accepts a complete signed record over loopback and returns
  its ID after durable storage. Peer gossip retains its existing wire format.
- `PUT /andfs/blocks/<hash>` writes content-addressed AndFS bytes over loopback.
  Wiredove records its public URL metadata with `PUT /andfs/media/<hash>`
  after writing the file. `GET /andfs/media/<hash>` reads that metadata.

Node relays also reconcile AndFS images referenced by verified records in
Markdown bodies and profile `image` / `image_original` fields. They request
missing blocks from connected APDS peers, verify each hash and length, and
write local image metadata only after all blocks are present. The durable
queue resumes after restart; unavailable images are retried, and completed
images are periodically rechecked. This does not transfer legacy APDS image
blobs or audio/video attachments. Image reconciliation accepts PNG, JPEG,
GIF and WebP, limits each image to 32 MiB, reserves at most 512 MiB for queued
and completed images, and tracks at most 4096 distinct images. Existing
non-replication storage is outside that budget. Inspect the local-only
`GET /andfs/images/status` for pending, retrying, complete, reserved and
verified byte counts. These are local observations, not a peer-wide receipt.

Verified signatures can arrive before their bodies. APDS keeps them pending by
body digest and attaches the body when its matching bytes arrive. Pending
signatures remain available through legacy gossip; `/records/sync` lists only
complete records. Duplicate deliveries do not add duplicate records.

Keep private data outside these public record and block interfaces.
