# Relay health investigation — APDS relays intermittently hang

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
