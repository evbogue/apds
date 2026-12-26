# Verify writer-policy rollout before activation

The CLI implements [writer policies](git-writers.mjs). Before activating a policy on a real repository, use a disposable repository to verify every intended reader honors grants, revocation and stale-policy rejection. Check that a reader continues serving the existing history and that the owner can restore sole control.

Record the reader versions and results. Production activation requires a separate decision.
