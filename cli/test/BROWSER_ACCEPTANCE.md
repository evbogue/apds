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
