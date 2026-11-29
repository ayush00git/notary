# Notary benchmarks: before and after the fixes

Two pages, generated only from Notary's own audit reports (data built 2026-11-28T21:15:52.706Z):

- [`notary-v2-benchmark.html`](notary-v2-benchmark.html): the improved Notary on 52 fresh experiments on the RealWorld "Conduit" app.
- [`notary-old-vs-new.html`](notary-old-vs-new.html): old (`main`) vs new on 110 paired audits. These are the first benchmark's 58 experiments, re-audited by both versions with `--no-refresh`, plus the 52 fresh ones, each audited by both. The old version re-audited now reproduces the first benchmark's original results in 58 of 58.

What changed in Notary (see `notary/src/checks/`):
1. The "as assigned" rebuild counts identities that reported several variants in their assigned arm, instead of dropping them as Flagsmith does.
2. New `quarantine` check: fails when the identities Flagsmith leaves out convert at a different rate from everyone else (Fisher's exact test, p < 0.001).
3. New `fragility` check: warns when a win would vanish if 3 or fewer of the winning arm's converters had not converted.

Files:
- `data.json`: one row per experiment, with both versions' verdicts and the numbers the pages draw.
- `falsewin-new.json`: the false-win simulator sweep, re-run on the new code (byte-identical to the first run).
- `raw-reports.tar.gz`: every audit report (old and new), the per-run rows and the synthetic-user ledgers. The local environment key is redacted.
- `harness/`: the scripts that ran the experiments and built the pages. They expect the Conduit builds from the `cloud/conduit-instrumented` branch and the first benchmark's data from `cloud/stats-run`, so they won't run from this folder alone.

Run log: Flagsmith's HTTP server stopped responding at 21:01 UTC during two parallel fallback-bug runs. Experiments 108–111 never finished and are excluded, and seeds 326–330 were re-run one at a time as experiments 112–116. Both pages give the details.
