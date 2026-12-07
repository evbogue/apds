# APDS shared record verification and feed polling

Status: ready for implementation. The investigation located the two verifiers and
the poll's full-inventory reads. No implementation or timing baseline has been
committed for this work order. Use current APDS `master` and ANProto App
`master` when starting, and record both baseline commits.

## Outcome

The APDS relay and bundled CLI use the same platform-neutral verifier for
ANProto signed-record envelopes. Historical records still round-trip. The
existing relay and CLI validation contracts remain explicit. A reproducible
loopback benchmark shows how cold catch-up, an idle poll, and catch-up after
one new record scale with inventory size.

Suggested split: Dot owns the APDS verification fixtures and implementation.
Muse owns the poll baseline and ANProto App integration checks. Both review
the compatibility matrix before merging the verification change. Measure
against the same fixture inventory and record any overlap before splitting
work across branches.

## Where the paths diverge

| Path | Current behavior |
| --- | --- |
| `apds.js` → `apds.inspectRecord` → `apds.open` → `lib/record.js` | Relay checks envelope shape, opens it with NaCl, validates timestamp/hash shape, and caches verified signatures in a bounded map. A missing or invalid record resolves to `null` on inspection. |
| `cli/core.mjs` → `openContentSignature` / `verifyContentRecord` | CLI uses WebCrypto Ed25519, canonical Base64 decoding, and explicit ID, author, and content checks. The CLI also requires well-formed text and limits content to 65,536 UTF-8 bytes. Invalid input throws. |
| `lib/record-inventory.mjs` | Node relay verifies exact record reads and local `POST /records`. Its request limit is 2 MiB for the JSON record. That limit and the CLI text limit serve different callers. |
| `cli/wiredove-http.mjs` → `listVerifiedPosts` | Numeric `/gossip/poll?since=…` reads and verifies public records before filtering by timestamp. |
| `cli/apds.mjs` → `pollRecords` | Native polling uses an opaque timestamp-and-ID cursor, reads Git records and social posts, and serves the selected Git history plus eligible posts. |
| `lib/record-inventory.mjs` → `/records/sync` | APDS uses an append-order inventory with generation-aware cursors and separate exact-record lookups. |

Queue logs have shown public feed poll timeouts and HTTP 503 responses while
the exact signed post was retrievable by ID. Treat full scans and repeated
verification as hypotheses to measure. Also count time spent waiting on the
backing relay.

## 1. Establish the compatibility baseline

Add a table-driven test that sends the same fixtures through relay inspection,
CLI envelope verification, and CLI complete-record verification as applicable.
Capture accepted results, rejected results, returned fields, and error behavior
before changing the implementation.

- [ ] Valid historical NaCl-signed fixture and a current CLI WebCrypto-signed
  fixture. Verify both in both directions using the unchanged wire bytes.
- [ ] Wrong expected record ID, wrong author, genuine signature with a changed
  body, changed signature, truncated envelope, invalid encoding/padding, invalid
  timestamp, and invalid content-hash field.
- [ ] Empty content, Unicode, malformed text, and records around the CLI byte
  limit. Check the relay request limit separately.
- [ ] Signature before body, body before signature, repeated delivery, and a
  concurrent inspection of the same signature. Preserve eventual completeness
  without making pending entries appear in the complete-record inventory.
- [ ] Valid author chains, missing predecessors, and multiple tips. Confirm that
  a verified envelope alone does not establish predecessor validity or feed
  eligibility. Keep these decisions with existing chain and storage callers.
- [ ] Record each disagreement explicitly. Distinguish legacy encoding quirks
  from failed cryptographic verification. Any proposed compatibility exception
  needs a fixture and evidence of historical use.

Use disposable identities and deterministic fixtures. Keep the expected signed
bytes and record IDs in the fixture assertions. Do not re-sign historical data.

## 2. Consolidate verification

- [ ] Extract envelope decoding and cryptographic verification into a shared
  module reachable by Node, Deno, and browser APDS. Prefer existing runtime
  primitives. Verify the actual browser import graph through both static and
  bundled entry points if the module path changes.
- [ ] Use that module in relay inspection and CLI verification. Leave request
  sizes, text size policy, body lookup, expected ID/author checks, and author
  chains at the layers that currently own them. Document the boundary wherever
  callers intentionally differ.
- [ ] Preserve relay `inspectRecord` result semantics, the bounded in-flight
  cache, and cache cleanup after an invalid signature. Preserve the CLI's
  rejection behavior and the public API contracts. Keep the legacy low-level
  `an.open`/signing APIs available to their existing callers.
- [ ] Avoid reopening a signature when one operation needs its authenticated
  hash first and validates the resulting body second, provided it reuses the
  verification result for those exact signed bytes.
- [ ] Run `npm test`, `npm run test:cli`, and `sh test/git-gossip.sh` in APDS.
  Run the platform-free CLI boundary check and a browser smoke test for the
  relay import path. Include the ANProto App checks in the companion handoff.

## 3. Measure the sync and poll paths

Use a disposable loopback relay and CLI Git service. Seed deterministic signed
records with a mix of social posts, profiles, and Git records. Run the same
workload on the baseline and candidate commits. Keep production state,
endpoints, and signing keys out of this exercise.

- [ ] Use at least two inventory sizes, such as 200 and 2,000 records, with five
  runs of each workload. Record runtime versions, fixture composition, errors,
  and median and slowest elapsed time.
- [ ] Measure **cold catch-up** from an empty reader checkpoint, an **idle poll**
  at the latest cursor, and **incremental catch-up** after one new signed record
  becomes complete. Measure relay restart separately if included.
- [ ] For numeric CLI poll, native CLI poll, and APDS record sync, report inventory
  pages fetched, records visited, signature verification calls, bytes transferred,
  and requests to the backing relay. Label any counters that include both
  client and server work.
- [ ] Compare numeric poll's same-timestamp boundary and native poll's
  timestamp-and-ID ordering. Test a late-arriving older record under the
  existing cursor contract. Keep APDS generation resets and append ordering
  independent of author timestamps.
- [ ] If the data confirms full-history work on an idle or one-record poll,
  implement the measured improvement in a separate commit. A warm path should
  reuse verified indexed results without serving purged data, stale authorization,
  corrupt content, or incomplete records. Test restart, reset, equal timestamps,
  and concurrent arrival, then repeat the baseline measurements.

## Handoff and completion

Open focused changes for the compatibility fixtures, verifier consolidation,
and any measured poll improvement. Include before/after tables, commands,
fixture counts, and exact commits. The app handoff should record build,
conformance, browser sync, and signed-record read results against the candidate
APDS revision. If a whole-inventory scan remains, identify the path and
measured cost explicitly. Source publication and production deployment are
separate steps.
