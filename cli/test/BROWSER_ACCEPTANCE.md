# Browser-to-peer fork acceptance integration

To exercise the actual browser acceptance against three disposable APDS
instances, build the ANProto App checkout and install its shared Playwright
dependencies. Use the matching browser acceptance implementation from App PR
#33 (or a later compatible revision), then run from APDS:

```sh
ANBOT_TEST_APP_CHECKOUT=/absolute/path/to/ANProto-app \
ANBOT_TEST_BROWSER_ACCEPTANCE=1 \
sh cli/test/merge-proposal.sh
```

Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE` if using a system Chromium instead of
Playwright's installed browser. The fixture injects a disposable delegated writer's
identity into the browser; it never reads a real account key. The App
requests and signatures reach the actual Git server. The test loses the
first acceptance response, retries the identical signed record, rejects
the stale proposal, and verifies clone and binary integrity on a third
relay after the first relay and writer have stopped.

The companion resume test opens a repository hash and a historical update hash. With the writer offline, it caches a chunk on disk, exits Chromium, removes that chunk from both replicas, and resumes from a second replica using the same browser profile. It compares the binary payload and runs Git object verification on the downloaded bundle.

## Incremental peer checkpoint and browser export

Run with the built ANProto App checkout and its Playwright Chromium:

```sh
node cli/test/peer-checkpoint.mjs /absolute/path/to/ANProto-app
```

The fixture publishes 32 increments through `publish --peer`, disconnects
the publisher after the replacement checkpoint manifest reaches the replica,
and checks that ordinary Git still sees the previous ref. It then retries the
same signed update, resumes incremental publication, and clones from a replica
with the older payloads removed. A subsequent full publication rolls the
repository back to the full-write format. With the writer offline, Chromium
downloads both the pinned incremental revision and the full rollback checkpoint.
The incremental export uses the replica's verified Git objects to produce a
standalone bundle with its own HEAD. Plain `git clone` checks out the incremental
commit even though the published ref has advanced. Both exports are checked
for exact commits, binary contents, and Git object integrity. The fixture uses
disposable loopback stores and identities throughout.

Omit the App checkout argument to run the Git and peer portion alone.

For a shorter test that exports the current incremental tip before any newer
full checkpoint exists:

```sh
node cli/test/peer-checkpoint.mjs /absolute/path/to/ANProto-app --export-only
```
