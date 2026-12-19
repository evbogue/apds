# P1 baseline: incremental Git publication

Run from an APDS checkout with its Node dependencies installed. Point at a
Git-SSB (ssbc) checkout with its dependencies installed:

```sh
node cli/test/git-publication-benchmark.mjs ../ssbc /tmp/p1-report.json
```

The destination JSON must not already exist. The benchmark creates isolated
loopback APDS writer and replica stores and a disposable Git-SSB receiver. It
uses a deterministic 32 MiB binary and ten separate one-line text edits.
Git-SSB receives normal smart-HTTP pushes; APDS uses the current CLI publish
path and requires peer confirmation after each publication. Both final cold
clones must match the expected commit and binary digest and pass `git fsck --full`.
No production network, application state, or real signing identity participates.

## Dec 18 baseline

See [per-push results, versions, fixture seed and recorded commands](fixtures/git-publication-baseline.json).
The first push sent a **33,564,940-byte Git payload** in both systems. Across
ten warm updates:

| Path | Total Git pack bytes |
| --- | ---: |
| Current APDS full bundles | 335,663,357 |
| Git-SSB receiver | 2,860 |
| Local incremental bundle candidate | 2,860 |

The incremental candidate excludes the verified prior commit with
`git bundle create <file> refs/heads/main ^<previous>`. This measures pack
size, not a working APDS incremental format or protocol parity. JSON reports
bundle, block, index, signed record and TCP counters separately. The APDS
loopback peer counters describe confirmed replica transfer; the Git-SSB TCP
counters describe smart HTTP to its receiving sbot, not native SSB replication.
Do not compare those counters as if the paths were identical. The initial
clone counters are separate from both push paths.

P1 remains open: specify the versioned artifact contract and dual-format
reader, then measure actual incremental replica traffic, native SSB peer
replication and checkpoint/retry/recovery cases before enabling writes.

## Checkpoint boundary probe

```sh
node cli/test/git-checkpoint-benchmark.mjs > /tmp/checkpoint-report.json
```

This isolated Git-only probe exercises the earlier byte-budget cutoff and
generates real bundles across the count boundary. It creates a full checkpoint
at edit 33 after 32 incremental bundles, removes all earlier bundle files, then
clones from the new checkpoint and applies edit 34. It verifies the exact head,
binary digest and `git fsck --full`. This is not an APDS rollout or peer wire
measurement.

## Incremental peer rotation

```sh
node cli/test/git-publication-benchmark.mjs /path/to/ssbc /tmp/p1-rotation.json --incremental
```

This mode publishes a full checkpoint, 32 incremental updates, a replacement
checkpoint, and one more increment. A separate APDS replica pulls each update
and verifies its Git history before advancing its selection. The report includes
round-trip pull time, per-push Git and TCP bytes, and newly stored replica block
bytes. The warm totals cover the first ten edits for comparison with the baseline.
APDS TCP counters cover the replica pull from the writer. Git-SSB TCP counters
cover the push to the receiving sbot.

The writer then stops and the replica drops blocks exclusive to the older
bundles while keeping signed records. A third APDS store pulls from that
replica. The benchmark checks the exact ref, binary digest, and Git object
integrity against the Git-SSB clone and records the cold recovery traffic.
