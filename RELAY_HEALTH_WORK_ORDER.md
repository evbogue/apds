# Relay health investigation — APDS relays intermittently hang

**Fixed 2026-11-29 (see "Reproduction" below): the opened-log rebuild is
now incremental — verified signatures are cached and only new entries are
verified, so polls stay flat (13–87ms at ~1,000 sigs, 0 failures on the
full export) instead of growing linearly. Overlong store keys are treated
as absent instead of 500ing. Fix + regression test in `apds.js`,
`lib/relay-node-store.mjs`, `test/relay-rebuild.mjs`. Pushed, not live:
the production relays still run the old code and need a redeploy.**

## Symptom

All three public APDS relay vhosts — `apds.anproto.com`, `apds.wiredove.net`,
`pub.wiredove.net` — intermittently stop answering HTTP: the TLS handshake
completes, then zero bytes come back and requests time out (15–60s). Minutes
later the same vhost answers in under a second. The three vhosts take turns:
at any given moment one may be fast while the others hang.

`wiredove.net` (the app site) is unaffected throughout — 200 in ~1s every time.

Observed 2026-11-29 (CST, probed from the Muse VM):

- ~16:20–16:45: `apds.anproto.com` hangs on every request (curl 20–60s
  timeouts; browser fetch fails DNS/timeout). `pub.wiredove.net` answers
  (200, ~1s).
- ~16:35: `apds.wiredove.net` fast (0.8s).
- ~16:42: `pub.wiredove.net` hangs on all requests, including
  `/gossip/poll`, for several minutes. `apds.wiredove.net` fast.
- ~16:46: `apds.anproto.com` fast (0.57s). A gossip upload proceeds
  (150 contents posted, 1 failure).
- ~16:51: `apds.anproto.com` hangs again; `apds.wiredove.net` hangs;
  pub slow (8.6s).

## What this is not (ruled out from outside)

- Not the reverse-proxy front door: TLS completes and HTTP/80 returns 308.
  The proxy is up; the backend behind it never answers.
- Not client traffic: `apds.anproto.com` hung on the very first request to
  it, before any upload traffic.
- Not the probing VM's egress: `wiredove.net` and other hosts stay fast
  from the same VM.

## Impact

- Browser-export gossip upload (2026-11-29 export, 2,040 entries: 996
  signatures, 980 contents, 50 photo blobs, 13 AndFS items) stalled:
  ~100 contents reached `apds.wiredove.net`, 150 of 534 reached
  `apds.anproto.com`; the rest is pending. Resume scripts live in
  `~/workspace/apds-gossip/` (`classify.mjs`, `diff.mjs`, `upload.mjs`):
  re-diff, then upload the remainder. All gossip POSTs are idempotent
  (the relay dedupes by hash).
- Relay-to-relay replication is lagging or not converging:
  `apds.wiredove.net` held 513 sigs / 444 contents; after ~101 contents
  were posted to it, `apds.anproto.com` showed 455 contents — only ~11
  more. The 1-minute replication timer / WS peering is not keeping the
  relays in sync promptly.

## Hypotheses (to verify on the host, not asserted)

1. Relay process wedged: event loop blocked. Candidates:
   `rebuildOpenedLog` full-store scan (runs whenever `sort=true`, i.e.
   after any write), git-gossip scan every 3s, 1-minute replication timer.
2. Relay crashing / restarting in a loop (systemd restart).
3. Host resource pressure (memory/CPU) as the store grows — each rebuild
   allocates the full opened log.
4. Reverse-proxy backend connection issue (stale keep-alive, backend
   timeout shorter than relay response time).

## Checks to run on the host

- `systemctl status apds-anproto.service apds-wiredove.service` (uptime,
  restart count); `journalctl -u apds-anproto.service --since
  "2026-11-29 16:00"` (errors, OOM kills, restarts).
- Bypass the proxy from the host: `curl -m 10
  http://127.0.0.1:9002/gossip/poll?since=0&limit=1` and `:9001`.
  Fast = relay fine, proxy at fault; slow = relay wedged.
- Resource use: memory/CPU of the relay processes; size of the APDS data
  dirs.
- Proxy logs for the three vhosts around 16:20–16:55: 502/504/timeouts
  per vhost.
- Confirm which code the live relays run: the live hosts lack the
  `/blobs/` route (404) and the `/andfs/blocks/` route (PUT returns 404,
  not 403), so they are NOT running current `serve-node.mjs` — they run
  an older `serve.js`. Related note for the AndFS work: remote PUT
  `/andfs/blocks/` is 403-by-design in `serve-node.mjs` (`localWrite`
  only); blocks move peer-to-peer only.

## Reproduction (local, 2026-11-29)

Reproduced with a disposable local relay (`serve-node.mjs`, temp data dir,
port 19102, same `relay-server.js` gossip code as live) fed the full
browser export (980 contents, 996 sigs, 50 photo blobs) with 5 concurrent
POSTs. Timings in `~/workspace/apds-gossip/repro-timings.csv`
(`repro.mjs`).

- Contents: fast throughout (median 6–9ms). Polls 1–6ms while the sig log
  is empty.
- Once signatures accumulate, every poll and every sig POST degrades
  roughly linearly with the sig count. Poll latency: 1.3s at 100 sigs,
  3.3s at 200, 5.4s at 300, 8.2s at 500, 9.9s at 600, 24s at 700, 14s at
  ~1,000. Individual sig POSTs: up to 20s, 13 of 996 failed outright
  (connection dropped while the relay was busy), plus 2
  `ERR_STREAM_UNABLE_TO_PIPE` adapter errors in the relay log.
- Total: 14 of 2,026 POSTs failed; 52 took over 2s or failed. Blobs:
  50/50 fast, 0 failed.

Mechanism (from `apds.js`): every signature write sets `sort=true`. The
next poll calls `ensureOpenLog()` → `rebuildOpenedLog()`, which re-reads
and re-verifies EVERY signature in the log — one Ed25519 `an.open` per
sig, synchronous nacl code that blocks the event loop — plus a content
hash check per sig, then re-sorts. Cost is O(n) per rebuild, so latency
grows with the record count and concurrent requests stall behind the
rebuild. That is the same failure shape as live (growing latency,
timeouts, dropped connections), just at smaller absolute numbers; the
live relays carry the same code plus WS peers, git-gossip scans, and the
replication timer, so they cross client timeouts sooner.

Secondary finding: one content POST returned 500
(`r21jhyG1BkQgYn8ziUfEw5FMnbvS7p4cOG3yBhx/7Uw=`). Its YAML `previous`
field is a ~300-char value instead of a 44-char hash; the relay does
`apds.get(previous)`, and the file-backed store turns the key into a
filename (`Buffer.from(key).toString('hex')`), which exceeds the 255-char
filename limit → `ENAMETOOLONG`. Untrusted input should not be able to
500 a request — validate key length before touching the store.

Likely fix direction (for Codex): make the opened-log rebuild
incremental (only verify new sigs since the last rebuild) instead of
re-verifying the whole log on every write, and/or move verification off
the request path; validate store keys by length/shape.

## Acceptance

- All three vhosts answer `GET /gossip/poll?since=0&limit=1` in under 2s,
  consistently, over an hour of repeated probes.
- A gossip write to one relay appears on the other two within minutes
  (same sig/content counts); the browser-export upload can run to
  completion without timeouts.
- If the cause is a wedged event loop, a fix or a guard (e.g. bounded
  rebuild, request timeout) lands with a regression probe.

## Context

- Relay code: `relay-server.js` (`handleHttpGossip`, directory handler),
  `serve-node.mjs` (wiring, `andfsBlocks` localWrite gate),
  `lib/andfs-blocks.mjs`, `gossip.js`.
- Recent related commits: `d567f14` (durable public record inventory and
  media metadata), `5febdad` (retry APDS WebSocket peers after failed
  connection).
