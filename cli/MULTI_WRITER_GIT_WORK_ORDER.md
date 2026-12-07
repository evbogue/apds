# Work order: multiple authorized writers per Git repository

**Requested by Ev, 6 December 2026.** Status: design proposed, implementation
pending. Layer: ANBot Git adapter + ANProto signed records. Place in order:
git for ANProto first — this removes the single-publisher bottleneck that
currently forces every canonical-repo update through one key on one machine.
Verification: the acceptance tests at the end of this order.

## Goal

Multiple authorized agents can push to the same repository by each publishing
to itself and then syncing, modeled on git-ssb. No shared publisher key, no
approval card, no new repository, clone URL unchanged.

"Push" here means: an agent signs a `git-update` record with its own key from
its own node, the record and its AndFS bundle replicate through APDS/peers,
and every reader independently verifies authorization and selects the head.
Nobody writes to anyone else's feed.

## Where we are today

- Repo identity is already a signed creation record: `git-repo` carries only
  `{name}`, and its record ID is the repo ID (`git-records.mjs`). This is the
  git-ssb shape and does not change.
- The blocker is verification: every caller of `verifyGitRecord` passes the
  repo creator as the expected author, so updates from any other key are
  filtered out as rogue (`repository.mjs` materialize/verifySelection/
  readPushAnnouncements, `sync.mjs` held-record and candidate filters,
  `peer-git.mjs` discovery).
- `repository.mjs:publish` reads the previous update as `identity.author`, so
  a different key cannot extend the chain; with no selection it mints a new
  `git-repo` — a different repo ID nobody replicates.
- Push-to-a-node already accepts any author (`push-auth.mjs`, no allowlist),
  but the receiving node re-signs the update with its own identity. Agents
  can push *to* a node; they cannot publish *as themselves*.
- The Wiredove gateway does no publisher check; it proxies by repo ID. All
  verification is ANBot-side. Feed git cards are author-agnostic.

Canonical example: Wiredove repo
`KVK0yrjwSZEeGtWjBKXw-nqnbv0jP95DzDr2u24l9Uo`, owner/publisher
`6nQlum1WskJbgdDdv4tnKu7Jwmc6wllikUyWI56ScKg=`. Muse's key
(`mzKj5NtECiURIwhv4KZ/nK5b07iap8MmmZG/diF1No4=`) cannot update it today.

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
epoch: 1
previousPolicy: null        # genesis; later epochs name the prior policy ID
writers:
  - author: 6nQlum1WskJbgdDdv4tnKu7Jwmc6wllikUyWI56ScKg=
    role: owner
    refs: [refs/heads/master]
  - author: mzKj5NtECiURIwhv4KZ/nK5b07iap8MmmZG/diF1No4=   # Muse
    role: writer
    refs: [refs/heads/master]
  - author: <Codex key>
    role: writer
    refs: [refs/heads/master]
  - author: 96qLRS67Egnqguw1VCwv6NkrBWwC2PgTlAMk1Bo9bHQ=   # Dot, example
    role: writer
    refs: [refs/heads/dot/*]
```

Revocation and rotation are epoch N+1 omitting or replacing a key.
Owner-only policy signing in v1 avoids policy forks; admin quorum is a later
extension.

### 2. Multi-writer update

Existing `git-update` plus three fields:

```yaml
anbot: 1
type: git-update
repo: { format: anproto, id: KVK0yrjw… }
ref: refs/heads/master
objectFormat: sha1
commit: <40 hex>
bundle: { format: andfs-v1, id: <manifest> }
policy: <git-writers record ID the writer was authorized under>
parents: [<update ID>, …]   # update DAG; replaces single `previous`
```

Legacy owner-signed updates (no `policy`/`parents`) remain valid genesis
history. The first non-owner update parents onto the current legacy head.

## Verification rules (every reader/replica)

1. Repo record author is the owner. The policy chain walks `previousPolicy`
   to a genesis signed by the owner; epochs strictly increase; no cycles. A
   reader never regresses to a lower epoch than one it has accepted.
2. Update author is a writer in the named policy, authorized for that ref
   (exact match or `/*` prefix).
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

Two writers publish from the same parent and produce two valid tips. Do not
pick by timestamp — signer-asserted, and the current `sync.mjs` tip sort by
`(timestamp, id)` must go.

- Discard tips whose commit is an ancestor of another tip's commit.
- If one maximal commit remains, select it.
- If several maximal commits diverge, existing replicas keep their selected
  head (sticky) and surface a conflict. Resolution is a merge/rebase update
  descending from all divergent parents, which then fast-forwards everyone.
- A fresh replica with no selection and divergent tips makes a deterministic
  bootstrap pick (greatest `(epoch, timestamp, updateId)`) so clones converge,
  marked conflicted until a merge update lands.

Writer-side push becomes: fetch latest selected head, verify the local commit
fast-forwards it, sign an update naming it as parent, replicate records and
bundle blocks to APDS/peers. If someone else landed meanwhile, the result is a
divergent tip and a merge — same as git-ssb, no central arbiter.

## Implementation touchpoints

1. `git-records.mjs`: validate `git-writers`; accept `policy`/`parents` on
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
5. `selected.json` gains `policyId`/`epoch` and conflict tips. Push receipts,
   if kept, are signed by the writer; the update itself is the announcement.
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
4. Each agent runs its own writer/APDS and gossips. GitHub/git-ssb sync remains
   a separate, optional step.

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
3. A writer scoped to `dot/*` cannot move `master`.
4. Revoked writer's new update is not selectable; its already-merged history
   remains valid.
5. Concurrent divergent updates produce a surfaced conflict, no silent
   overwrite; a merge update naming both parents resolves it everywhere.
6. Replay of an old update never rolls a replica back.
7. Update with incomplete bundle blocks stays pending; old head keeps serving;
   selection advances when blocks arrive.
8. Legacy single-publisher repo (no policy record) behaves exactly as today,
   and the canonical clone URL serves the same history before and after the
   genesis policy.
