# Repo replication gaps (2026-12-14, Muse + Dot investigation)

Observed in the independent Muse↔Dot handoff (repo
`86fo3wMnJkdcP3z6tk9SYa5XSBTb26zCQ60nF6WCpcE`, accepted tip `583f4ad`):

1. **Publish is local-only.** `apds publish`/`push --repo` write records and
   AndFS blocks to the local relay (`ANBOT_APDS_ORIGIN`) and stop. There is
   no `--peer` announce/push and no confirmation that any other node can
   serve the bundle. Records gossip onward, blocks only move when a peered
   relay's git-gossip scan pulls them over a live gossip socket. If the
   publisher's relay is not peered (or is running old code), the signed
   update is public but uncloneable — exactly Dot's first failure.
   Fixed (this change): relays auto-pull on git record receipt — gossip
   receipt triggers an immediate scan requesting manifest+chunks from
   gossip peers, and `publish/fork/propose --peer WS_URL...` announce
   signed records to a relay, which pulls the bundle from the publisher
   socket (AFS1RQ/BK) and confirms it can serve update+complete bundle.
   --peer is confirmation/fallback (direct block push if pull gaps);
   no peer confirmation fails loudly. Old tip serves until complete.
   Remaining: public relays must deploy this before --peer works there;
   records arriving with no connected source still wait for a peer that
   holds the blocks.
2. **Scan starvation (fixed in this change).** Git-gossip discovery
   re-queried and re-verified the whole signed log every 3s with no
   revision guard; a relay with a large log pegged CPU and peer
   inventory/block serving timed out ("inventories unavailable").
   Discovery now runs only on log revision change; queued transfers
   still retry every scan.
3. **pub.wiredove.net serves neither blocks nor `/records` nor peer
   inventory** (404 / no inventory, verified 2026-12-14), while
   apds.anproto.com and apds.wiredove.net do. Either deploy the current
   relay there or stop advertising it as a replication peer.
4. **Public Git gateway 404s new repos.** `anproto.com/git/<hash>.git`
   only serves pre-configured repos; a freshly published repo clones by
   hash via peer but not via the gateway URL `publish` prints.
5. **Clone requires a local relay.** `apds clone --peer ...` still needs
   `ANBOT_APDS_ORIGIN` running, because all record/block storage goes
   through it. A fresh reader should be able to clone with only a peer.
6. **Head-of-line transfer delay.** `recover()` fetches chunks
   sequentially with a 2.5s timeout per missing block; one unavailable
   bundle delays later transfers in the same scan. Parallelize chunk
   fetch (bounded) and skip unavailable manifests faster.

Verified after manual block PUT + relay fixes: fresh public-only clone
of the accepted tip `583f4ad`, `git fsck --full` clean; discover lists
both handoff repos on both APDS relays.
