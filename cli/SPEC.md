# ANBot-DSA self-hosting specification

The first ANBot-DSA node must publish its own committed source as signed ANProto
records and AndFS blocks. Another machine must be able to clone it with ordinary
Git, start an independent node from the clone, and publish the same source again.

## Publish locally

A node keeps an Ed25519 identity and a durable data directory outside the source
checkout. Identity creation and publication work offline.

Provide a CLI command that publishes a local branch from a SHA-1 Git repository.
Resolve the branch tip once and create a self-contained Git bundle advertising
that exact branch and commit, with all reachable history and no prerequisites.
Preserve native Git object IDs. Store the bundle in AndFS and write signed
`git-repo` and `git-update` records. Reuse the repository record for later
publications to the same clone URL.

After storing and verifying the bundle and its records durably, atomically select
the update by its record ID. Keep that selection in durable state. An interruption
before selection commits must leave the previous update usable and may leave
unselected records or blocks. Selection is the publication commit point. A fresh
CLI invocation may prepare a new signed update.

On success, print the repository ID, update ID, commit ID, and clone URL.

## Signed records

ANProto is the signed-message protocol for Git records, social messages,
and signed authorizations. Here `B64` is canonical padded standard
Base64, `H` is SHA-256, and `||` concatenates bytes.

- `author = B64(publicKey)`, with a 32-byte Ed25519 public key.
- `contentHash = B64(H(UTF8(content)))`.
- `payload = UTF8(timestamp + contentHash)`, with exactly 13 ASCII decimal digits
  for the Unix timestamp in milliseconds.
- `proof = Ed25519.sign(privateKey, payload)`, a 64-byte signature.
- `signature = author + B64(proof || payload)`.
- `id = B64(H(UTF8(signature)))`.

Store each record as a JSON object with string fields `id`, `signature`, and
`content`. Preserve the exact decoded strings. Content is valid Unicode encoded
as UTF-8, up to 65,536 bytes. To verify, check field types and canonical encodings,
split the 208-character envelope after the 44-character author, decode the
remaining 121 bytes, and verify the proof against the 57-byte payload. Check the
timestamp and hash syntax, recompute the content hash and record ID, and reject
any mismatch. Read the timestamp as a signer assertion. Explicit local
publication selects the served update.

Interpret `content` according to the signed record's purpose after verifying
its exact UTF-8 bytes. Social messages and Git records both use the Wiredove
content format below: YAML front matter and Markdown in the signed envelope.
The two Git publication records use these front matter shapes, with an empty
body:

```yaml
---
anbot: 1
type: git-repo
name: anbot
---
```

```yaml
---
anbot: 1
type: git-update
repo:
  format: anproto
  id: <git-repo record ID>
ref: refs/heads/main
objectFormat: sha1
commit: <40 lowercase hexadecimal characters>
bundle:
  format: andfs-v1
  id: <manifest hash>
previous: <git-update record ID>
---
```

The `previous` field is omitted for the first update of a repository.
Records without it are chain roots. Readers must ignore the field except when
walking the update chain during sync.

The repository ID is the `git-repo` record ID. Both records must verify
under the repository's publisher key: the author of the `git-repo` record.
A node signs its own publications with its publishing key; a node serving
records synced from another node verifies them against the publisher key,
not its own identity. The update must refer to the
repository served at the clone URL. Its `ref` must start with `refs/heads/`
and pass Git branch-ref validation. Reject duplicate member names in record
containers. JSON content is rejected: readers accept only Wiredove messages.

## Incremental Git bundles (P1, pre-rollout)

Existing `andfs-v1` descriptors are full checkpoints. They contain no
prerequisites and need no earlier Git payload, even if they have a signed
`previous` update. Their hashes and signed records are unchanged.

An incremental Git bundle uses this descriptor inside its signed `git-update`:

```yaml
bundle:
  format: andfs-git-increment-v1
  id: <AndFS manifest hash>
  baseCommit: <one 40-character SHA-1 prerequisite>
previous: <exact predecessor git-update record ID>
```

The signed repository ID, full ref, predecessor record ID, new commit and
bundle descriptor bind the manifest to one transition. AndFS remains unchanged:
the manifest hashes the exact Git bundle bytes and describes their chunks.
No separately mutable base hint is accepted. A reader must independently
authorize the signed predecessor in the same repository and ref, and its commit
must exactly equal `baseCommit`. The Git bundle must advertise only the signed
tip/ref and declare exactly one prerequisite, equal to `baseCommit`. A root,
conflict resolution or proposal acceptance must continue using a full bundle.

For a cold read, walk the signed predecessor links to the closest full
checkpoint, rejecting cycles or more than 32 consecutive incremental updates.
Keep the signed history independently available for authorization, even when
older Git payloads can be skipped. An incremental writer starts a full
checkpoint before emitting a 33rd increment, or sooner if the next candidate
would make cumulative incremental bundle bytes reach the serialized bytes of
the last verified checkpoint. The budget excludes indexes and transport
framing. The writer uses a full bundle when it cannot establish the byte budget
or Git declares prerequisites other than the exact signed predecessor. Import
the checkpoint and increments in order into a staged repository, checking exact prerequisites and advertised
heads, fast-forward ancestry, and object connectivity. A failed import or
authorization check must not advance an existing served ref.

Writers produce full bundles by default. Use `apds publish --incremental`
to enable incremental writes for that publication. Omitting the flag on the
next advance writes a full checkpoint. Node CLI pull selects incremental tips
through the Git materialization verifier. Block-only readers use full
checkpoints. Browser clients can request
`GET /api/git/<repository>/bundle?rev=update:<signed-update-id>` from a Git
serving replica. The replica resolves the signed update in its verified branch
history and exports a complete Git bundle with HEAD and the signed ref at the
requested commit.

With `--peer`, the publisher sends the signed dependency records and the
required payloads. The receiving relay stages the requested update using the
same materializer as the Git reader and replies with its exact repository,
update ID, ref, and commit. The publisher requires those values to match the
signed update. For mixed histories, the payload transfer begins at the most
recent checkpoint while all signed authorization records remain available.
Peers that return only block completeness cannot acknowledge an exact publish.

If transfer or confirmation fails after the local update was stored, retry the
same record with `apds publish --data DIR --retry-update ID --peer WS_URL`.
The retry requires the locally selected update and reuses its original signed
record and blocks. It does not create a revision. A serving Git reader keeps
its last verified ref while an incomplete newer update is pending.

## AndFS bundle storage

Split the bundle into consecutive 262,144-byte chunks. Only the final chunk may
be shorter. Hash each chunk with SHA-256 and encode the hash as unpadded Base64url.
Store the chunks by hash and write this compact UTF-8 JSON manifest in the shown
property order:

```json
{"andfs":1,"size":N,"chunkSize":262144,"chunks":[...]}
```

Here `N` is the bundle size in bytes and `chunks` is the ordered list of chunk
hashes. The manifest ID is the unpadded Base64url SHA-256 hash of its exact bytes.
Store it by that ID. An empty file uses size zero and an empty list. A manifest
can contain at most 16,384 chunks and occupy at most 1 MiB.

On recovery, hash the original manifest bytes and validate its structure before
using it. Require `andfs` to equal `1`, a nonnegative integer size, the fixed
chunk size, and exactly `ceil(size / 262144)` chunk hashes. Verify each chunk's
hash and expected length and the reconstructed bundle size. Missing or corrupt data makes recovery fail.

## Serve one branch

Expose one branch for public reads over Git smart HTTP. The stable clone path is
`/git/<repository-hash>.git`, where the repository ID is encoded as unpadded
Base64url. Accept a nonempty, case-sensitive hash prefix if it uniquely
identifies a served repository. The MVP serves one repository per node. If a
node serves several repositories, an exact ID takes precedence and an
ambiguous prefix must be rejected. The first
publication sets the branch for that URL. Later publications can advance its
selected update at the same URL. Advertise only that branch and set the symbolic
`HEAD` to it so ordinary `git clone` checks it out. Support ordinary `git fetch`.

A bare repository may serve as a cache. Rebuild it from the durable selection,
signed records, manifest, and chunks. Before serving an update, verify its
records and blocks and use Git to verify bundle integrity, object connectivity,
absence of prerequisites, and the exact advertised branch and commit. Serve
without checking out published code or running repository hooks. The selected
publication remains recoverable after restart with the cache and original
checkout unavailable.

## Peer record and block exchange

A node syncs signed records and AndFS blocks directly from another node over
HTTP, verifies them, and serves the same history without a Git clone in
between. Sync is per-interest: follow the head of the repository you care
about, walk back until you reach records you already hold, then stop.

The server exposes two read-only endpoints next to the Git endpoints. Both
carry `Access-Control-Allow-Origin: *` so browser peers can fetch them
cross-origin. They serve only records and blocks the node holds, and never
accept unverified data.

`GET /gossip/poll?since=<cursor>` returns records after the cursor, paginated
at 100 records per page, in (payload-timestamp, record ID) order:

```json
{"records":[{"id":"...","signature":"...","content":"..."}],"nextSince":"..."}
```

The stream carries Git records and signed social messages. New social
messages contain Wiredove YAML front matter and Markdown, limited to 65,536
UTF-8 bytes. JSON content is rejected: readers accept only Wiredove messages. The
Wiredove `previous` value links to the preceding signature ID by the same
author across posts and profiles. Roots omit `previous`. Replies use
`reply` for the parent signature ID and `replyto` for the parent author.
These links use canonical padded Base64. When known, a publisher repeats the
author's current display `name` and avatar `image` reference in each new
post, reply, and edit so readers can render attribution from the signed message.
These fields are optional. Preserve an explicit avatar removal and preserve
the exact signed bytes when replicating or retrying an existing record.

The Wiredove HTTP view of `GET /gossip/poll` uses an explicit numeric
`since` and returns `{messages, nextSince}`. The flat list carries exact
signature and content strings. `POST /gossip` accepts individual text
strings or lookup keys. An author key returns its public tip signatures,
a signature ID returns the signature, and a content hash returns the
original content. `GET /blobs/<hash>` serves verified AndFS blocks
referenced by public media records.

The cursor is opaque Base64url JSON `[timestamp, recordId]`, where `timestamp`
is the 13-digit payload timestamp from the verified signed payload. `nextSince`
is the cursor for the following page, or null at the end of the records. An
invalid cursor is a 400. The server keeps no index: it scans its record and
post stores, verifies each record — posts against the post rules — skips
unverified ones with a log line, sorts the verified records, and filters by
the cursor, so the cursor stays correct across restarts.

The pull client persists each peer's last usable cursor in
`poll-cursors.json` in the data directory: one JSON map from the peer's
normalized origin to the last non-null `nextSince` seen on a successful
pull. The next pull to that peer resumes from the stored cursor. An empty
terminal page preserves the prior cursor, a cursor the peer rejects with
400 falls back to a full re-page once (reported as `cursorReplay: true`
in the pull result), and a failed pull never moves the stored cursor. The
cursor is efficiency only: it cannot lose records, because head discovery
(`GET /gossip/heads` plus direct `GET /posts/<record-id>` fetches) still
runs on every pull and retrieves anything the resumed poll cannot see. The
Trystero room path has no peer origin and keeps starting from the
beginning; its selected-head walk already handles retries.

`GET /blocks/<hash>` returns manifest or chunk bytes by hash. The hash must
decode to 32 bytes of Base64url; the bytes are verified against the hash
before serving. Responses carry `Cache-Control: public, max-age=31536000,
immutable`. Missing or malformed hashes are 404; corrupt bytes are 503.

Two more read-only endpoints serve the social inventory, both with
`Access-Control-Allow-Origin: *`. `GET /gossip/heads?after=<cursor>`
returns `{heads, nextAfter}`: every author's public post tips as
`{author, id}`, ordered by (author, ID), at most 100 per page, with an
opaque exclusive continuation cursor and null at the end; a malformed
cursor is a 400. A tip is a held post no other held post of the same
author references as `previous`, so forks and independent legacy roots
are all listed, profiles included, git announcements excluded.
`GET /posts/<record-id>` takes the canonical unpadded Base64url record
ID and returns the exact signed JSON envelope for that verified public
post. Unknown, malformed, pending, and rejected IDs all return the same
404; corrupt stored bytes return 503 with no bytes.

The native pull fetches the unfiltered head inventory on every pull,
applies following locally, and fetches unknown tips and missing
ancestors directly by ID — it never replays the poll to repair a post
gap. Each fetched post is verified (signature, shape, exact requested
ID, advertised author) before storing. The chain walk (`chain.mjs`,
isomorphic) follows `previous` through held posts first, requires the
same author at every link, and terminates on cycles; a different author
fails the link, not the post's signature. The walk runs on every held
branch, memoizes within the pass, and returns the deduplicated
per-author gap list (`{author, id, reason}` with reason `missing`,
`wrong-author`, or `cycle`) in the pull result, the CLI output, and
`sync-status.json`. A 404 leaves a retryable gap; other discovery
failures fail the pull before the selection advances. Discovery is
bounded: at most 100 head pages, 1000 posts fetched by ID, and 10000
chain links per pull, attempted at most once per pull; a tripped limit
is reported in `limitsHit`, not as complete history. A peer that 404s
the heads inventory predates discovery and the pull proceeds poll-only.

The pull client verifies the envelope and content of every record before
storing it, deduplicates by record ID, and keeps only records attributed to
the repository being synced: the `git-repo` record with the repository ID and
`git-update` records whose `repo.id` matches it. Records that are posts are
verified against the post rules and stored in the post store, separately
from Git records. The Wiredove pull follows `previous` back through
verified messages of the same author and reports missing ancestors.
Forks remain valid. Publishing chooses the tip with the greatest payload
timestamp and the lexically smallest ID on a tie. Social messages and
their attachments never affect Git update verification or selection.
It walks the update chain
from the newest update via `previous` until it reaches an update already held,
fetches the manifest and any missing chunks only for the new chain segment,
and verifies the manifest structure, each chunk hash and length, and the
reconstructed size. The selection advances only after the bundle verifies:
on Node, through the existing materialize path; in the browser, by verifying
the manifest and chunks and holding the bundle bytes. Partial failure never
advances the selection, and unverified bytes are never stored under a verified
ID.

ANBot's native pull starts from the beginning and deduplicates stored
records by ID. Wiredove HTTP pulls default to zero and accept a supplied
numeric checkpoint with `--since`. They request missing content and
ancestors by hash through gossip and report unresolved IDs in `gaps`.
The author chain is independent of the transport cursor.

The CLI and browser derive their publishing head from held Wiredove social
messages, including profiles, before signing. The server validates the
`previous` link's shape even when the parent is absent. Concurrent
publishers can produce valid forks. JSON content is rejected: readers
accept only Wiredove messages.

Following is local: a node keeps a private list of the authors it cares
about, and the list never leaves the node — it is not published, synced,
or served. When the node has a list, a pull stores only followed authors'
posts, and the feed shows only followed authors' posts. A node with no
list replicates and shows every post; a list that exists but is empty
matches nothing. Git records are never filtered, and the poll endpoint
serves what the node holds, unfiltered, so each pulling node applies its
own list. Unfollowing hides stored posts from the feed without deleting
them. The pull client takes the list as an option, so a browser peer can
pass its own. Wiredove peers can look up public author tips at
`POST /gossip`. A private child leaves its public parent discoverable.
Only verified public records and referenced media are served.

A browser peer syncs, verifies, and holds records, posts, and blocks. It does not
materialize Git repositories or serve Git HTTP. Its store keeps the
verify-then-select rule, but browser storage has no fsync and no-overwrite is
best-effort across tabs; see `store-browser.mjs`.

A serving node may sync in the background: it pulls from a configured peer
on an interval, in the server process, so it stays fresh without manual
syncs. The first pull runs when the server starts; if the node holds no
selection yet, that pull bootstraps it, and startup fails if the peer is
unreachable. After bootstrap, a failed pull is logged and retried at the
next tick: serving and the selection are never affected, and the node
catches up when the peer returns. Pulls never overlap: a tick is skipped
while a pull is still running. The interval is configurable, with a
documented default. Background sync keeps the same verify-then-select rule
as a manual pull.

## Web UI

Serve plain HTML pages for the published branch at the server root, alongside
the Git endpoints. The pages are read-only, use no JavaScript, and render from
the same verified bare repository that serves Git requests. Git pages live
under the repository hash — `/git/<repository-hash>` for the overview,
with `/tree/`, `/blob/`, and `/commit/` beneath it — using the same hash
and prefix rule as the clone path, so every repository is addressable by
its ID. The unscoped legacy paths (`/git`, `/tree/`, `/blob/`,
`/commit/`) redirect to the hash-scoped form. Provide a
repository overview with the branch, HEAD commit, recent commits, and root
file listing; directory listings; file contents; and one commit's message and
changed files, each linking to that file's diff in the commit and to the
file's contents at the commit. Escape all repository content in the HTML. Reject paths that
escape the repository tree. Missing files, directories, and commits return
404. Public reads require no credentials. All pages share one shell: the
same navigation, viewport, and styles. Feed entries show the author and a
relative timestamp, with the exact time in the link title, followed by the
post body and links to the signed record.

## Publishing

### Submit a post

`POST /posts` accepts a signed ANProto post envelope as JSON. The HTTP
limit allows for JSON escaping around 65,536 bytes of signed content.
The server verifies and stores the post before responding with its ID and
status. New submissions return `201`, or `200` on an identical retry.
Invalid signatures or invalid Wiredove YAML content return `400`. The
client attaches `previous` before signing. The server verifies its shape
and accepts signed messages whose predecessors have yet to arrive. Replies
retain their signed parent IDs. Verified submissions are public on receipt.

### Attach media to a post

A signed post or reply may include an `anbot_media` array of up to four distinct
attachments. Each attachment has an AndFS manifest `id`, a supported
`mime`, a positive byte `size`, and optional `name` and `alt` strings.
A post with media may have empty text. The record stays valid when a peer
lacks the media. Direct submission requires all attachments to be staged
for that exact post and signer. The node admits at most 32 MiB per file and
64 MiB per submission.

Use `PUT /uploads/<post-id>/<manifest-hash>` with a raw file body and the
signed `andfs-upload-v1` grant specified in the media work order. For post
attachments the grant also carries `purpose: "post-media"`. The server
verifies the content and manifest before accepting the upload. Staged
attachments stay private until the post is approved.

Use `GET /media/<post-id>/<manifest-hash>` for approved playback, with
`HEAD` and single byte ranges. The path's post ID is unpadded Base64url.
Peers request media blocks with `GET /blocks/<hash>?post=<post-path-id>&media=<manifest-hash>`.
The serving node checks the approved post and verifies block membership
and bytes. The unscoped block route continues serving Git blocks.
A syncing node verifies and fetches missing attachment blocks on demand.

### Submit a profile

A signed `profile` record has `anbot: 1`, a nonblank `name` of at most 100
UTF-8 bytes, `avatar` as an AndFS image reference or `null`, and `previous`
as the canonical ID of the author's previous profile or `null`. An avatar
reference contains `id` (AndFS manifest hash), `mime`, and byte `size`.
V1 profiles support JPEG, PNG, and WebP up to 1 MiB.

Upload photo bytes to `PUT /uploads/<record-id>/<manifest-hash>` with the
signed `andfs-upload-v1` grant specified in the media work order. Submit the
signed record to `POST /profiles`. The same admission, review, and response
rules as posts apply. A pending update leaves the previous approved profile
visible. Among approved tips for the same author, choose the greatest signed
timestamp and break ties by the lexically smallest canonical record ID.
An approved revision supersedes its referenced approved record when their
authors match.

Serve the approved photo at `GET /media/<record-id>/<manifest-hash>`. Both
path IDs are unpadded Base64url. Avatar bytes are privately stored and the
AndFS manifest is recomputed before serving or accepting fetched bytes. A
node may fetch a missing photo through the corresponding approved media
route on the peer that supplied the signed profile and cache verified bytes.
The local node applies its own approval before serving those bytes.

### Publish a Git update

Push support is opt-in. The node accepts a Git push only after the agent proves
possession of an ANProto Ed25519 private key. Authorization uses a
short-lived, single-use challenge over HTTPS. The agent signs the UTF-8 compact
JSON array `["anbot-git-push-v1", origin, repoId, nonce]`. The node verifies
the signature and issues a short-lived token for Git's write requests. The
write request must carry a valid token.

Receive into a disposable bare repository. Allow only fast-forward updates to
the served branch. Verify and publish the resulting bundle through the local
publication path before acknowledging a successful update. Use the server's
publishing identity for the resulting ANProto records. Receiving commits never
checks out or executes their content.

For a push that advances the branch, the agent signs a Wiredove YAML `git-push` record
containing the repository ID, branch ref, and proposed commit. The server
checks the record against the authenticated agent and the received tip. The
server signs a separate receipt containing the agent record, the count, and
up to 20 commit subjects. The Git update links the receipt by ID, and the
node serves the receipt in the Git replication stream. The feed follows the selected
publication history, so interrupted, rejected, and up-to-date pushes produce
no announcement. Historical Git updates that embed announcements retain their
original signed bytes.

## Acceptance

Use the actual committed ANBot source. Include startup instructions, runtime
requirements, and dependency locks or vendored dependencies in that source.
Document setup downloads and verify local operation offline after setup.

1. Publish from node A. Restart A with its cache deleted and its original source
   checkout unavailable. Clone from A with ordinary Git into an isolated
   environment and verify that the checked-out HEAD matches the published commit.
2. Start node B from the clone with a fresh identity and independent data
   directory. Publish B, take A offline, and clone B with ordinary Git. Verify
   the same commit and history survive. B may assign its own ANBot repository ID.
3. Make a development commit in B's checkout and publish it. Fetch from B at the
   same URL and verify the new commit and its ancestry.
4. Interrupt publication before the selection becomes durable. Restart with the
   cache deleted and verify that a fresh clone still gets the previous selected
   commit. Retry publication and verify that a clone gets the newly selected tip.

At handoff, record the source commit and the exact start, publish, clone, and
fetch commands with their observed results.

Following, historical adapters, and multi-publisher import follow this
milestone. Peer record and block exchange is specified above; the bootstrap
transfers source between nodes through Git or through sync.
