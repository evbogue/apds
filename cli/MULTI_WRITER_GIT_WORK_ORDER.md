# Work order: multiple authorized writers per Git repository

**Status:** Confirmed by Ev on 8 December 2026. Design and implementation remain open.
The active Git adapter and signed-record handling live in APDS under `cli/`.
The standalone ANBot checkout preserves the earlier design and repository history.

## Review implementation

The review branch implements owner-signed allowlists for the selected ref.
See [Owner-managed Git writers](README.md#owner-managed-git-writers) for the
CLI flow. The existing owner key remains authoritative. Use a disposable
repository and keys for review. Production reader rollout and activation remain
open.

The current wire format uses `ref`, `base`, and a complete `writers` array of
public keys in `git-writers`. Updates use `policy`, the existing `previous`
link, and optional `mergeParents` for other signed update IDs. This preserves
the legacy update field and avoids changing the repository ID. Competing
verified tips produce a conflict on both new and existing readers. An
existing reader keeps serving its verified selection. A new reader can
bootstrap from the owner before joining the shared peer set.

## Goal

Ev, Muse, and Codex can already create Git commits and push from the shared Mac.
The shared local writer signs the ANProto ref update with the configured repository
publisher key, regardless of who authored the Git commit or ran `git push`.

Enable an authorized writer on a separate node to publish an update to the same
canonical repository using their own ANProto key. The original repository ID,
clone URL, Git authorship, and shared-writer workflow remain available. The owner
grants ref access through a signed policy. Each reader verifies the writer,
update ancestry, and bundle before advancing the ref.

## Current publishing flow

- From Wiredove's enrolled `ANapp/master` checkout, plain `git push` goes to the
  local publish queue, then to the APDS CLI's ANBot writer on port 8793. The
  writer signs the ref update using its configured identity and stores the
  Git records and AndFS bundle in local APDS on port 9000. The queue delivers
  a separate signed feed announcement to local APDS.
- The local APDS launch agent maintains one direct WebSocket connection to
  `wss://apds.wiredove.net/`. Both public APDS hostnames use the same production
  store. This path has delivered a new signed feed announcement automatically.
  Git readers still need a verified ref update and all bundle blocks. The
  Trystero pull and production APDS paths remain relevant to Git replication.
- Verify announcement delivery and the public Git ref independently. At the
  8 December check, Anproto served Wiredove commit `840d7ed` while Wiredove
  served `e52e536`. Treat this as an observed replication difference. Keep the
  public endpoints read-only and show delayed publication as pending.
- GitHub and git-ssb remain source synchronization destinations under the
  workspace instructions. Preserve those workflows independently of how
  ANProto writers authorize and sign updates.

Canonical example: Wiredove repo
`KVK0yrjwSZEeGtWjBKXw-nqnbv0jP95DzDr2u24l9Uo`, owner/publisher
`6nQlum1WskJbgdDdv4tnKu7Jwmc6wllikUyWI56ScKg=`. Its signed `git-repo`
creation record defines the repository ID. The existing reader paths expect
owner-signed updates. In `repository.mjs`, publishing also loads the prior
update under the current signing identity. An independent writer needs explicit
selection of the existing repository and verified access to its predecessor;
creating a new repository would produce a different ID.

## What git-ssb teaches

Copy:

1. Repo identity separate from publisher identity; updates are signed records
   referencing the repo, authored by whoever pushes.
2. Causal parents on every update (`refsBranch`/`repoBranch` = the heads the
   pusher built on). This makes multi-writer merge deterministic instead of a
   timestamp race.
3. Conflict refs instead of last-writer-wins: concurrent branch moves surface
   explicitly; a merge push linking both heads resolves them.
4. Content-addressed packs/bundles as blobs; the update record carries refs
   plus blob hashes. AndFS already fits.
5. Publish-to-self, then gossip. Each agent's node accepts pushes locally and
   signs with its own key.
6. Fork = new repo record with an `upstream` pointer and inherited
   refs/objects, giving a PR-style flow.

Avoid:

- git-ssb has essentially no authorization for public repos: anyone naming
  the repo ID can move or delete refs, with no fast-forward check. ANProto
  adds a signed writer set checked at selection time (below).
- Missing causal links degrade git-ssb merge to a timestamp winner. Require
  parents in every multi-writer update.
- Replication scope silently limits who can push effectively. Sync must follow
  repo heads and authorized writer authors per-interest, and a push whose
  bundle blocks have not arrived is pending, never silently dropped.
- Raw conflict UX. Surface conflict state deliberately; do not leak graph
  internals into clone/fetch branch names without a UI decision.

## New records

### 1. Writer policy (`git-writers`)

Signed by the repo owner (author of the `git-repo` record), hash-chained.
Needed because `git-repo` is immutable — an existing repo cannot gain writers
any other way. Absent policy record means writers is just `[repo author]`
(back-compat).

```yaml
anbot: 1
type: git-writers
repo: { format: anproto, id: KVK0yrjwSZEeGtWjBKXw-nqnbv0jP95DzDr2u24l9Uo }
ref: refs/heads/master
epoch: 1
previousPolicy: null        # later epochs name the prior policy ID
base: <last accepted update ID>
writers:
  - <Muse public key>
  - <Codex public key>
```

The owner is implicit. Revocation and rotation are epoch N+1 with the full
replacement list. Competing owner-signed policies at a known epoch block
policy advancement and require operator resolution.

### 2. Multi-writer update

Existing `git-update` with a policy reference and causal parents:

```yaml
anbot: 1
type: git-update
repo: { format: anproto, id: KVK0yrjw… }
ref: refs/heads/master
objectFormat: sha1
commit: <40 hex>
bundle: { format: andfs-v1, id: <manifest> }
policy: <git-writers record ID the writer was authorized under>
previous: <selected update ID>
mergeParents: [<other update ID>]   # only for a merge
```

Legacy owner-signed updates without a policy remain valid genesis
history. The first non-owner update parents onto the current legacy head.

## Verification rules (every reader/replica)

1. Repo record author is the owner. The policy chain walks `previousPolicy`
   to a genesis signed by the owner; epochs strictly increase; no cycles. A
   reader never regresses to a lower epoch than one it has accepted.
2. Update author is a writer in the named policy, authorized for that ref
   (exact match).
3. Every parent is a valid update for the same repo/ref, and the commit
   fast-forwards each parent commit (`merge-base --is-ancestor`). A merge
   update names both divergent parents and descends from both. Non-fast-forward
   is rejected on protected refs.
4. Bundle is self-contained (no prerequisites, as today), `bundle list-heads`
   exactly matches the signed ref/commit, `fsck` clean. An update is
   selectable only once its bundle blocks are complete locally; until then it
   is pending and the old head keeps serving.
5. Selection is monotonic: a new head's commit must descend from the currently
   selected commit. Replayed old updates never roll a replica back.
6. Revocation is prospective for selection: once a reader knows an epoch
   revoking writer W, W's updates naming older epochs are no longer selectable
   as new heads, but already-merged history stays valid. Signer timestamps are
   assertions; epoch causality is the clock, not wall time.
7. Unauthorized updates are ignored and not stored, preserving current
   rogue-update behavior (`test/replay-transport.mjs`).

## Divergent heads

Two writers can publish from the same parent and produce two valid tips.
For policy-enabled refs, resolve ancestry from signed update links.

- Discard updates referenced as an ancestor of another candidate.
- If one maximal commit remains, select it.
- If several maximal commits diverge, existing replicas keep their selected
  head (sticky) and surface a conflict. Resolution is a merge/rebase update
  descending from all divergent parents, which then fast-forwards everyone.
- A fresh replica reports the conflict and waits for a merge or a sync from a
  peer with an already verified selection.

Writer-side push becomes: fetch latest selected head, verify the local commit
fast-forwards it, sign an update naming it as parent, replicate records and
bundle blocks to APDS/peers. If someone else landed meanwhile, the result is a
divergent tip and a merge — same as git-ssb, no central arbiter.

## Implementation touchpoints

1. `git-records.mjs`: validate `git-writers`; accept `policy` and `mergeParents` on
   `git-update`.
2. `repository.mjs`: `publish` accepts an existing selection under a writer
   identity and reads the previous update by its actual author (fix the
   `identity.author` read); `materialize`, `verifySelection`, and
   `readPushAnnouncements` verify writer membership instead of
   `author === publisher`.
3. `sync.mjs`: held-record filter and tip selection use the writer set and the
   divergent-head rules above; store authorized writers' records from any
   author.
4. `peer-git.mjs`: advertise `writers` instead of `publisher`; verify records
   by their own author plus membership.
5. `selected.json` gains `policyId`/`epoch` and conflict tips. Keep the signed ref update and the user-visible feed announcement independently
   verifiable. Preserve the queue’s one-announcement behavior and exact-byte retry.
6. Push-to-a-node (`push-auth.mjs`/`receive.mjs`) is unchanged, but the
   receiving node's key must be a writer since it re-signs. Publish-to-self
   needs no receive path at all.
7. Wiredove replicas (anproto.com, wiredove.net) upgrade their ANBot reader
   before the genesis policy is published. Old readers stay on the last
   owner-signed head — stale, not broken.

## Migration for the canonical Wiredove repo

1. Ship reader support first (above). Clone URL
   `/git/KVK0yrjwSZEeGtWjBKXw-nqnbv0jP95DzDr2u24l9Uo.git` is untouched
   throughout; repo ID remains the original `git-repo` record ID.
2. Owner publishes genesis `git-writers` epoch 1 naming the agent keys and ref
   scopes Ev decides.
3. First non-owner update parents onto the current legacy head and names the
   genesis policy.
4. Each independent writer runs its own writer/APDS and replicates to the
   configured peers. Preserve the existing GitHub and git-ssb source sync.

## Security notes

- A compromised writer key can publish malicious fast-forwards until revocation
  propagates — same exposure as a GitHub collaborator. Optional hardening:
  protected refs require k-of-n `git-update-approval` co-signatures before
  selection.
- Owner key compromise is total (it can rewrite the writer set). Keep the
  owner key offline except for policy changes; consider threshold/admin policy
  signing later.
- Full self-contained bundle per update is expensive but preserves today's
  recovery guarantee. Incremental bundles chained through parents are a
  separate decision.
- Spam/DoS: store only authorized writers' repo records; cap bundle size and
  update rate per writer.

## Decisions for Ev

- Owner-only policy signing vs admin quorum.
- Dot direct-to-`master` vs scoped `dot/*` branches (and Codex's scope).
- Sticky-conflict vs deterministic tiebreak for divergent heads.
- Force-push ever allowed, and on which refs.
- Writer expiry/rotation cadence.

## Acceptance tests

1. Two writer identities publish fast-forward updates to the same repo from
   separate data dirs; a third replica syncs both and selects the later head.
2. An unauthorized key's update is ignored and not stored (rogue-update test
   still passes).
3. A writer authorized for a different ref cannot move `master`.
4. Revoked writer's new update is not selectable; its already-merged history
   remains valid.
5. Concurrent divergent updates produce a surfaced conflict, no silent
   overwrite; a merge update naming both parents resolves it everywhere.
6. Replay of an old update never rolls a replica back.
7. Update with incomplete bundle blocks stays pending; old head keeps serving;
   selection advances when blocks arrive.
8. Exercise the normal local queue with distinct Git commit authors. Verify the
   existing issuer still signs the ref update, both commit authors are retained,
   and the queue delivers one feed announcement. Independently exercise an
   authorized remote writer, including delayed blocks and a retry that reuses
   the same signed announcement. Check both public Git endpoints and public
   APDS before declaring the publication complete.
9. Legacy single-publisher repo (no policy record) behaves exactly as today,
   and the canonical clone URL serves the same history before and after the
   genesis policy.
