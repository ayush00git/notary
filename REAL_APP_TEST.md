# Notary, tested on a real app

We ran Notary against a well-known open-source app it had never seen: the
[RealWorld "Conduit"](https://github.com/gothinkster/node-express-realworld-example-app)
API (Node, Express, Prisma; MIT). We added a Flagsmith experiment to it, sent
seeded synthetic users through it over HTTP, and audited every experiment. That
came to 56 experiments on a local, self-hosted Flagsmith 2.295.2.

This page is the short version. The full write-up (every table, with the
Flagsmith experiment id for each run), the test harness and the raw audit reports
live on the branch `cloud/stats-run` (`STATS.md` and `stats/`), so they don't
weigh down `main`.

## Bottom line

**Notary is a strong instrumentation-bug catcher.** It blocked all 20 buggy
experiments, 10 of which Flagsmith had reported as 97–99.9% winners, and it
never blocked a correctly instrumented one.

**It is not a complete statistical safeguard.** It certified one pure chance
winner, and in one bug pattern its "corrected" number leans toward the variant.

## The setup

- **The test:** a "Share your first article" card on the home page (`write_prompt`)
  vs no card (`control`), split 50/50.
- **Exposure:** recorded when the home page is loaded (`GET /api/user`), using the
  Flagsmith Node SDK's `getExperimentFlag`.
- **Conversion:** `article_published`, recorded when a user publishes
  (`POST /api/articles`).
- **Traffic:** 600 synthetic users per experiment. They sign up, load home, may
  come back and log in, and publish with a known, seeded probability for each
  variant. That probability is the ground truth.

The instrumentation is on the branch `cloud/conduit-instrumented`, as one commit
on top of an unmodified copy of the upstream code. It isn't merged into `main`,
because it vendors a third-party app.

## Results

| scenario | runs | what Flagsmith reported | what Notary did |
|---|---|---|---|
| Correct wiring, no real difference (10% vs 10%) | 16 | 1 chance winner, 2 chance losers | No false blocks. Certified the 1 chance winner. |
| Correct wiring, real winner (10% vs 18%) | 16 | 9 winners | Certified exactly those 9 and blocked none. |
| Bug: exposure logged on the wrong event | 10 | **A false winner in all 10** (97–99.9%) | **Blocked 10/10** (sample-ratio check) |
| Bug: hardcoded fallback variant before the flag loads | 10 | No verdict, a badly broken split and no warning | **Blocked 10/10** (assignment, corrected-result and sample-ratio checks) |

On all 32 correctly wired runs, Notary's rebuilt numbers matched Flagsmith's
exactly. Flagsmith's counts also matched the known ground truth exactly.

## The two bugs, and how they were found

There was no Anthropic API key in the test environment, so Notary's own
`diagnose` agent was not used. The diagnosis instead started from the evidence
returned by Notary's MCP tool `failure_evidence`, then went to the app's source.
Each one-line fix was checked by re-running fresh experiments (4 of 4 passed
every check).

| bug | what the evidence showed | cause | one-line fix |
|---|---|---|---|
| Wrong event | Only ~37% of the variant arm was exposed; no mismatched variants | The variant's exposure was recorded at login, so only returning users (all the publishers) were counted | Record the exposure for everyone at the home-page load |
| Hardcoded fallback | 16–42% of users reported the variant although Flagsmith assigned them control, all in one direction | The home page used a hardcoded `'write_prompt'` until a background flag fetch finished | Wait for the real flag instead of falling back |

## Weaknesses we found in Notary

1. **It can certify a lucky result.** With clean data and one look at the
   results, it cannot tell a chance winner from a real one. That happened in 1 of 16
   no-difference runs.
2. **Its "corrected" number can be biased.** Notary leaves out users who reported
   two different variants, the same way Flagsmith does
   (`notary/src/checks/assignment.ts`, `certified.ts`). In the fallback bug those
   users included many of control's converters. So in 4 of 10 runs, Notary's
   corrected figure said the variant was "winning" when there was no real
   difference. The verdict was still DON'T SHIP; only the explanatory number was
   misleading.

## False-win simulator

Notary's built-in simulator gives the chance that an experiment with no real
difference shows a winner. We ran it at 300 users per arm and a 10% base rate,
with 10,000 runs per cell.

| treatment arms | 1 look | 5 looks | 10 looks |
|---|---|---|---|
| 1 | 1.4% | 1.7% | 2.5% |
| 2 | 2.7% | 3.7% | 4.6% |
| 3 | 4.0% | 5.1% | 5.9% |

More variants and more peeks both raise the risk of a false win.

## What this does and doesn't prove

- **The users are synthetic.** The ground truth is known exactly, but the behaviour
  is modelled, not real.
- **The bugs were written by the tester,** knowing what Notary checks for. Bugs
  outside its checks would get through. One example is losing exposures equally in
  both arms.
- **16 runs per clean scenario is a small sample.** It is good enough to show the
  pattern but not to pin down exact rates.
- **Not exercised:** the AI diagnose agent, rollout containment, approve/ship,
  guardrail metrics and multi-variant experiments.
