# Notary on a real app: RealWorld "Conduit"

Every number below comes from a run made in this session (2026-11-28) against a local, self-hosted Flagsmith 2.295.2. Nothing is estimated or filled in. Experiment ids are Flagsmith's own, so every row can be traced. The raw per-run files are in [`stats/runs/`](stats/runs/).

## TL;DR

| arm | what | runs | Notary verdicts | Flagsmith said | Notary right? |
|---|---|---|---|---|---|
| A | correct instrumentation, true rates 10% / 10% | 16 | 15 NO WINNER, **1 CERTIFIABLE**, 0 DON'T SHIP | 1 winning, 2 losing, 13 inconclusive | No false blocks (0/16). It certified the one chance winner (exp 20, 95.1%), because it can't tell a lucky draw from a real win on clean data. |
| B | correct instrumentation, true rates 10% / 18% | 16 | **9 CERTIFIABLE**, 7 NO WINNER, 0 DON'T SHIP | 9 winning, 7 inconclusive | Yes. It certified exactly the runs Flagsmith called and blocked none. Observed power 9/16 (95% CI 33–77%); simulated expectation 78.5%. |
| C1 | bug: exposure logged on the wrong event | 10 | **10 DON'T SHIP** | **10 false winners** (97.1–99.9%) | Yes, 10/10. Caught only by the sample-ratio check. |
| C2 | bug: hardcoded fallback variant, flag read before it loads | 10 | **10 DON'T SHIP** | 0 winners (9 "collecting data", 1 inconclusive) | Yes, 10/10 (assignment, corrected and SRM checks all fail). **But** Notary's "corrected" figure itself said "winning" in 4/10, a bias I traced to Notary's code (below). |
| D | false-win simulator, arms {1,2,3} × looks {1,5,10} | 9 cells × 10,000 sims | – | – | 1.4% (1 arm, 1 look) rising to 5.9% (3 arms, 10 looks) |

Both bugs fixed with the one-line changes proposed below: 4/4 verification runs pass every check (exp 57–60).

## Environment: what was there, what was missing, what I did

- **Node**: v22.23.5 was preinstalled; the README asks for 24+. I installed **v24.22.3** from nodejs.org into `/opt/node24`, and everything below ran on it.
- **Docker**: the CLI was present but the daemon wasn't running. I started `dockerd` by hand.
- **Images**: `docker.flagsmith.com` is **blocked** by this sandbox's egress proxy (403), and Docker Hub answered **429 Too Many Requests**. I pulled `flagsmith/flagsmith:latest` and `postgres:15.5-alpine` from `mirror.gcr.io` and retagged them to the names `infra/docker-compose.yml` expects, so `infra/` is unchanged. The image is **2.295.2**, the same release Notary's rebuild code says it follows (`certified.ts` header).
- `jq` 1.7 and `curl` 8.5 were present. GitHub clones worked.
- `docker compose -p flagsmith up -d` → liveness 200 within ~10 s. `./bootstrap.sh` ran clean (both warehouses `connected`).
- **Notary self-tests (Node 24.22.3):** `npm test` → **17 test files, 282 tests, all passed**. `npx tsc --noEmit` → **0 errors**.
- No Anthropic key: Notary's `diagnose` agent was **not run**. I did the diagnoses myself from the MCP `failure_evidence` tool (below).

## The app: RealWorld "Conduit" (Node/Express/Prisma)

**Choice:** [`gothinkster/node-express-realworld-example-app`](https://github.com/gothinkster/node-express-realworld-example-app) at `30b68e1`. It is the Node reference implementation of the RealWorld spec (the "Medium clone" implemented in dozens of stacks), **MIT** licensed (declared in `package.json`; the repo has no LICENSE file). Why this one:
- Node/TypeScript, so the Flagsmith Node SDK drops straight in.
- Pure JSON HTTP API. No browser is needed; synthetic users drive it with `fetch`.
- Small (~1.5k lines), so it can be instrumented and reviewed in one sitting.
- It has a natural funnel: **sign up → load home (`GET /api/user`) → publish an article (`POST /api/articles`)**. "Published an article" is the conversion.

It runs stock with its own Postgres (`postgres:15.5-alpine` on 127.0.0.1:54330, kept separate from Flagsmith's) after `prisma migrate deploy` and `nx build`.

**Wiring (branch `cloud/conduit-instrumented`, two commits on top of `main`):**
1. `ca482eb`: an unmodified upstream snapshot in `conduit/`, so the instrumentation is a clean diff.
2. The instrumentation commit (see `git show` on that branch; 6 files, ~25 lines of app changes plus one new module):
   - `conduit/src/app/experiments/first-post-prompt.ts` (new). A Flagsmith client with `enableEvents`, pointed at the self-hosted events API. `firstPostPromptFor(username)` reads the flag with **`getExperimentFlag`**, which records the `$flag_exposure` itself (the documented way), and returns a "Share your first article" card for `write_prompt` or `null` for control. `recordArticlePublished` calls `trackEvent('article_published')`.
   - `auth.controller.ts`: `GET /api/user`, the call a RealWorld client makes to render the home page, returns `onboarding.firstPostPrompt`. That is the exposure point.
   - `article.controller.ts`: `POST /api/articles` records the conversion.
   - `main.ts`: SIGTERM flushes buffered events before exit.
   - Identity is the username. With no Flagsmith env vars the experiment is off.

**Flag + experiment (per run, `stats/lib.mjs:createExperiment`):** a new MULTIVARIATE flag `first_post_prompt_<run>` (value `none` = control, plus variation `write_prompt`), an occurrence metric on `article_published` with direction up, and an experiment at 100% rollout split 50/50, started through the admin API. Each run gets a new flag because Flagsmith allows one active experiment per flag.

## Traffic and ground truth

`stats/lib.mjs:sendUsers`. 600 users per run, 12 concurrent, mulberry32 seeded. Two dice per user are drawn up front, so a user's behaviour depends only on the seed and the arm the app served:
1. `POST /api/users` (sign up).
2. Load home `GET /api/user`. The arm served is read from the response. "Engaged" users (`roll < max(rate) + 0.15`) load it immediately; the rest after a 300 ms think time. This only matters if the app is timing-sensitive; correctly instrumented, it isn't.
3. The user publishes iff `roll < rate[arm served]`.
4. Publishers always come back (they log in to write); non-publishers come back with probability 0.3: `POST /api/users/login` → `GET /api/user`.
5. Publishers `POST /api/articles`.

`stats/run.mjs` runs one experiment end to end: create the experiment → start Conduit on a free port → send users → SIGTERM (flush) → `node src/cli.ts audit <id> --out <report>`, where Notary itself asks Flagsmith to refresh results. `stats/batch.sh` ran the whole sample two at a time. **App errors across all 52 batch runs: 0. Non-zero Conduit exits: 0.**

The "truth" columns below are the ledger: what the app actually served on the first home load, and whether that user published. In A, B, C1 and the fix runs that equals the assignment. In C2 it doesn't, because the bug serves the fallback.

Exactly what ran:
```
set -a; source infra/flagsmith.env; set +a
BUG_APPS=<dir with the two bug builds> stats/batch.sh      # A 1-16, B 101-116, C1 201-210, C2 301-310
node stats/falsewin-sweep.ts > stats/falsewin-sweep.json  # D
node stats/mcp-evidence.mjs 37 38 ... 56                  # failure_evidence over MCP
node stats/summarize.mjs > stats/tables.md
```

## A. Clean, no real difference (true 10% vs 10%)

| seed | exp id | truth control | truth write_prompt | Flagsmith control | Flagsmith write_prompt | Flagsmith chance-to-win | Notary rebuild = Flagsmith? | exposed C / V | SRM p | assign / corrected / SRM | verdict |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | 5 | 33/294 (11.2%) | 32/306 (10.5%) | 33/294 (11.2%) | 32/306 (10.5%) | 37.7% inconclusive | yes | 294 / 306 | 0.624 | P / P / P | NO WINNER |
| 2 | 6 | 37/307 (12.1%) | 35/293 (11.9%) | 37/307 (12.1%) | 35/293 (11.9%) | 48.4% inconclusive | yes | 307 / 293 | 0.568 | P / P / P | NO WINNER |
| 3 | 7 | 28/270 (10.4%) | 23/330 (7.0%) | 28/270 (10.4%) | 23/330 (7.0%) | 3.5% losing | yes | 270 / 330 | 0.014 | P / P / P | NO WINNER |
| 4 | 8 | 36/299 (12.0%) | 23/301 (7.6%) | 36/299 (12.0%) | 23/301 (7.6%) | 1.2% losing | yes | 299 / 301 | 0.935 | P / P / P | NO WINNER |
| 5 | 9 | 30/328 (9.1%) | 30/272 (11.0%) | 30/328 (9.1%) | 30/272 (11.0%) | 75.7% inconclusive | yes | 328 / 272 | 0.022 | P / P / P | NO WINNER |
| 6 | 10 | 35/306 (11.4%) | 33/294 (11.2%) | 35/306 (11.4%) | 33/294 (11.2%) | 46.7% inconclusive | yes | 306 / 294 | 0.624 | P / P / P | NO WINNER |
| 7 | 12 | 25/291 (8.6%) | 28/309 (9.1%) | 25/291 (8.6%) | 28/309 (9.1%) | 57.8% inconclusive | yes | 291 / 309 | 0.462 | P / P / P | NO WINNER |
| 8 | 11 | 33/319 (10.3%) | 27/281 (9.6%) | 33/319 (10.3%) | 27/281 (9.6%) | 37.8% inconclusive | yes | 319 / 281 | 0.121 | P / P / P | NO WINNER |
| 9 | 13 | 23/282 (8.2%) | 22/318 (6.9%) | 23/282 (8.2%) | 22/318 (6.9%) | 26.7% inconclusive | yes | 282 / 318 | 0.142 | P / P / P | NO WINNER |
| 10 | 14 | 29/296 (9.8%) | 34/304 (11.2%) | 29/296 (9.8%) | 34/304 (11.2%) | 69.8% inconclusive | yes | 296 / 304 | 0.744 | P / P / P | NO WINNER |
| 11 | 15 | 30/291 (10.3%) | 37/309 (12.0%) | 30/291 (10.3%) | 37/309 (12.0%) | 72.5% inconclusive | yes | 291 / 309 | 0.462 | P / P / P | NO WINNER |
| 12 | 16 | 33/278 (11.9%) | 38/322 (11.8%) | 33/278 (11.9%) | 38/322 (11.8%) | 49.0% inconclusive | yes | 278 / 322 | 0.072 | P / P / P | NO WINNER |
| 13 | 17 | 27/322 (8.4%) | 23/278 (8.3%) | 27/322 (8.4%) | 23/278 (8.3%) | 48.0% inconclusive | yes | 322 / 278 | 0.072 | P / P / P | NO WINNER |
| 14 | 18 | 36/300 (12.0%) | 31/300 (10.3%) | 36/300 (12.0%) | 31/300 (10.3%) | 24.3% inconclusive | yes | 300 / 300 | 1.000 | P / P / P | NO WINNER |
| 15 | 19 | 32/280 (11.4%) | 39/320 (12.2%) | 32/280 (11.4%) | 39/320 (12.2%) | 60.9% inconclusive | yes | 280 / 320 | 0.102 | P / P / P | NO WINNER |
| 16 | 20 | 18/303 (5.9%) | 33/297 (11.1%) | 18/303 (5.9%) | 33/297 (11.1%) | 95.1% winning | yes | 303 / 297 | 0.806 | P / P / P | CERTIFIABLE |

A totals: 16 runs; verdicts CERTIFIABLE 1, DON'T SHIP 0, NO WINNER 15; Flagsmith said winning 1, losing 2, inconclusive 13; check fails: assignment 0, corrected 0, SRM 0; user errors 0; non-zero Conduit exits 0.

- **No false blocks: 0 of 16 DON'T SHIP.** Assignment, corrected result and SRM passed in all 16. The lowest SRM p was 0.014 (seed 3), well above Notary's 0.001 threshold.
- **Notary's recomputed numbers match Flagsmith's in 16/16**: same n per arm and the same chance-to-win to 1e-9. Flagsmith's per-arm counts also equal the ground-truth ledger exactly in 16/16, so no events were lost.
- **Chance winners and losers:** Flagsmith named a chance **loser twice** (seeds 3 and 4, exp 7 and 8; 3.5% and 1.2% chance to win), which Notary turned into NO WINNER. It named a chance **winner once** (seed 16, exp 20: 18/303 vs 33/297, 95.1%), and **Notary certified it**. That is a false certification. Notary's checks are about instrumentation and design, and on clean data with one look they can't distinguish a lucky draw from a real lift. Its own false-win check said ~1.4% for this design. One in 16 (CI 1.1–28%) is consistent with a small rate, but the sample is far too small to measure it.

## B. Real winner (true 10% vs 18%)

| seed | exp id | truth control | truth write_prompt | Flagsmith control | Flagsmith write_prompt | Flagsmith chance-to-win | Notary as-assigned | Notary rebuild = Flagsmith? | SRM p | assign / corrected / SRM | verdict |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 101 | 21 | 31/287 (10.8%) | 58/313 (18.5%) | 31/287 (10.8%) | 58/313 (18.5%) | 97.8% winning | 97.8% winning | yes | 0.288 | P / P / P | CERTIFIABLE |
| 102 | 22 | 37/316 (11.7%) | 51/284 (18.0%) | 37/316 (11.7%) | 51/284 (18.0%) | 95.9% winning | 95.9% winning | yes | 0.191 | P / P / P | CERTIFIABLE |
| 103 | 23 | 37/314 (11.8%) | 55/286 (19.2%) | 37/314 (11.8%) | 55/286 (19.2%) | 97.6% winning | 97.6% winning | yes | 0.253 | P / P / P | CERTIFIABLE |
| 104 | 24 | 33/304 (10.9%) | 37/296 (12.5%) | 33/304 (10.9%) | 37/296 (12.5%) | 72.0% inconclusive | 72.0% inconclusive | yes | 0.744 | P / P / P | NO WINNER |
| 105 | 25 | 29/296 (9.8%) | 60/304 (19.7%) | 29/296 (9.8%) | 60/304 (19.7%) | 99.1% winning | 99.1% winning | yes | 0.744 | P / P / P | CERTIFIABLE |
| 106 | 26 | 28/267 (10.5%) | 70/333 (21.0%) | 28/267 (10.5%) | 70/333 (21.0%) | 99.2% winning | 99.2% winning | yes | 0.007 | P / P / P | CERTIFIABLE |
| 107 | 27 | 38/296 (12.8%) | 51/304 (16.8%) | 38/296 (12.8%) | 51/304 (16.8%) | 88.2% inconclusive | 88.2% inconclusive | yes | 0.744 | P / P / P | NO WINNER |
| 108 | 28 | 40/294 (13.6%) | 59/306 (19.3%) | 40/294 (13.6%) | 59/306 (19.3%) | 94.1% inconclusive | 94.1% inconclusive | yes | 0.624 | P / P / P | NO WINNER |
| 109 | 29 | 30/302 (9.9%) | 49/298 (16.4%) | 30/302 (9.9%) | 49/298 (16.4%) | 96.6% winning | 96.6% winning | yes | 0.870 | P / P / P | CERTIFIABLE |
| 110 | 30 | 24/286 (8.4%) | 40/314 (12.7%) | 24/286 (8.4%) | 40/314 (12.7%) | 91.8% inconclusive | 91.8% inconclusive | yes | 0.253 | P / P / P | NO WINNER |
| 111 | 31 | 34/296 (11.5%) | 56/304 (18.4%) | 34/296 (11.5%) | 56/304 (18.4%) | 96.9% winning | 96.9% winning | yes | 0.744 | P / P / P | CERTIFIABLE |
| 112 | 32 | 29/289 (10.0%) | 47/311 (15.1%) | 29/289 (10.0%) | 47/311 (15.1%) | 93.5% inconclusive | 93.5% inconclusive | yes | 0.369 | P / P / P | NO WINNER |
| 113 | 33 | 32/285 (11.2%) | 59/315 (18.7%) | 32/285 (11.2%) | 59/315 (18.7%) | 97.5% winning | 97.5% winning | yes | 0.221 | P / P / P | CERTIFIABLE |
| 114 | 34 | 33/305 (10.8%) | 39/295 (13.2%) | 33/305 (10.8%) | 39/295 (13.2%) | 79.3% inconclusive | 79.3% inconclusive | yes | 0.683 | P / P / P | NO WINNER |
| 115 | 35 | 33/299 (11.0%) | 56/301 (18.6%) | 33/299 (11.0%) | 56/301 (18.6%) | 97.7% winning | 97.7% winning | yes | 0.935 | P / P / P | CERTIFIABLE |
| 116 | 36 | 40/297 (13.5%) | 48/303 (15.8%) | 40/297 (13.5%) | 48/303 (15.8%) | 77.5% inconclusive | 77.5% inconclusive | yes | 0.806 | P / P / P | NO WINNER |

B totals: 16 runs; verdicts CERTIFIABLE 9, DON'T SHIP 0, NO WINNER 7; Flagsmith said winning 9, losing 0, inconclusive 7; check fails: assignment 0, corrected 0, SRM 0; user errors 0; non-zero Conduit exits 0.

- **Certified 9/16; blocked 0/16.** Notary certified every run Flagsmith called winning and none of the others.
- **Reported vs corrected chance-to-win:** identical in all 16. With correct instrumentation there is nothing to correct, so Notary's figure equals Flagsmith's.
- The 7 misses are all Flagsmith "inconclusive" (72.0–94.1%). Simulating Flagsmith's inference as Notary implements it (`stats/power-b.ts`, 10,000 sims) gives an expected power of **78.5%**. The observed 56% (CI 33–77%) is on the low side. In 6 of the 7 misses the realised variant rate came out at only 12.5–16.8%. In the 7th (seed 108) control came out high (13.6% vs 19.3%).

## C. Realistic instrumentation bugs (true 10% vs 10%)

Both bugs are patches on top of the correct instrumentation ([`stats/bugs/wrong-event.patch`](stats/bugs/wrong-event.patch), [`stats/bugs/fallback.patch`](stats/bugs/fallback.patch)). Both typecheck and build. Line numbers below are in the patched `conduit/src/app/experiments/first-post-prompt.ts` and `conduit/src/app/routes/auth/auth.controller.ts`.

### C1: exposure logged on the wrong event

The developer's reasoning, as written in the patch: brand-new users go through a welcome tour, so the card is "first seen on the dashboard they land on when they sign in". Control is recorded on the home load; `write_prompt` only at login.

| seed | exp id | truth control | truth write_prompt | Flagsmith control | Flagsmith write_prompt | Flagsmith chance-to-win | Notary as-assigned | exposed C / V | SRM p | mismatch / multi-value | assign / corrected / SRM | verdict |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 201 | 37 | 32/294 (10.9%) | 32/306 (10.5%) | 32/294 (10.9%) | 32/109 (29.4%) | 99.8% winning | 99.8% winning | 294 / 109 | 3.1e-20 | 0 / 0 | P / P / **F** | DON'T SHIP |
| 202 | 38 | 29/313 (9.3%) | 27/287 (9.4%) | 29/313 (9.3%) | 27/101 (26.7%) | 99.6% winning | 99.6% winning | 313 / 101 | 2.0e-25 | 0 / 0 | P / P / **F** | DON'T SHIP |
| 203 | 39 | 35/312 (11.2%) | 31/288 (10.8%) | 35/312 (11.2%) | 31/92 (33.7%) | 99.9% winning | 99.9% winning | 312 / 92 | 7.0e-28 | 0 / 0 | P / P / **F** | DON'T SHIP |
| 204 | 40 | 28/299 (9.4%) | 33/301 (11.0%) | 28/299 (9.4%) | 33/115 (28.7%) | 99.8% winning | 99.8% winning | 299 / 115 | 1.5e-19 | 0 / 0 | P / P / **F** | DON'T SHIP |
| 205 | 41 | 23/312 (7.4%) | 37/288 (12.8%) | 23/312 (7.4%) | 37/120 (30.8%) | 99.9% winning | 99.9% winning | 312 / 120 | 2.5e-20 | 0 / 0 | P / P / **F** | DON'T SHIP |
| 206 | 42 | 30/291 (10.3%) | 24/309 (7.8%) | 30/291 (10.3%) | 24/97 (24.7%) | 99.1% winning | 99.1% winning | 291 / 97 | 6.9e-23 | 0 / 0 | P / P / **F** | DON'T SHIP |
| 207 | 43 | 27/314 (8.6%) | 35/286 (12.2%) | 27/314 (8.6%) | 35/111 (31.5%) | 99.9% winning | 99.9% winning | 314 / 111 | 7.1e-23 | 0 / 0 | P / P / **F** | DON'T SHIP |
| 208 | 44 | 32/315 (10.2%) | 20/285 (7.0%) | 32/315 (10.2%) | 20/99 (20.2%) | 97.1% winning | 97.1% winning | 315 / 99 | 2.5e-26 | 0 / 0 | P / P / **F** | DON'T SHIP |
| 209 | 45 | 14/273 (5.1%) | 28/327 (8.6%) | 14/273 (5.1%) | 28/111 (25.2%) | 99.5% winning | 99.5% winning | 273 / 111 | 1.4e-16 | 0 / 0 | P / P / **F** | DON'T SHIP |
| 210 | 46 | 30/297 (10.1%) | 32/303 (10.6%) | 30/297 (10.1%) | 32/108 (29.6%) | 99.8% winning | 99.8% winning | 297 / 108 | 5.9e-21 | 0 / 0 | P / P / **F** | DON'T SHIP |

C1 totals: 10 runs; verdicts CERTIFIABLE 0, DON'T SHIP 10, NO WINNER 0; Flagsmith said winning 10, losing 0, inconclusive 0; check fails: assignment 0, corrected 0, SRM 10; user errors 0; non-zero Conduit exits 0.

**Flagsmith's reported winner vs Notary:** Flagsmith called `write_prompt` a **winner in 10/10 runs (97.1–99.9%)**, control at 5.1–11.2% vs `write_prompt` at 20.2–33.7%, with no true difference. Notary said **DON'T SHIP in 10/10**. Only the **sample-ratio check** fired (p from 1.4e-16 to 7.0e-28). The assignment check passed, correctly: every reported variant is the assigned one. Notary's "corrected" figure is the same as Flagsmith's (still 97–99.9% winning). Notary can't correct for identities that were never exposed, so SRM is the only defence here.

**My diagnosis (from `failure_evidence`, exp 37–46).** The evidence is one failed check: SRM, with `write_prompt` at 92–120 exposures against ~200 expected and control at the full ~300, plus zero mismatches. Every `write_prompt` identity is therefore real but filtered: only about 37% of that arm is exposed. That is the share of users who come back and log in (publishers plus 30% of the rest), which points at an exposure recorded on a later, return-only event. In the source:
- `first-post-prompt.ts:69`: `if (!showCard) recordExposure(flag, username);`. The home load records control only.
- `first-post-prompt.ts:80` / `auth.controller.ts:34`: `write_prompt` is recorded in `recordFirstPostPromptSeenOnSignIn`, on login. Every publisher logs in, so the variant arm is enriched with publishers.

**One-line fix:** `first-post-prompt.ts:69` → `recordExposure(flag, username);`. That records every enrolled user at the home load. The login exposure becomes a harmless same-value duplicate, which can be deleted later along with `auth.controller.ts:34`. **Verified:** exp 57 and 60 after the fix: exposed 298/302 and 300/300, all checks pass, NO WINNER.

### C2: hardcoded fallback variant, flag read before it loads

To keep Flagsmith off the home page's critical path, the variant is prefetched at sign-up and login without awaiting it. The home load uses `variants.get(username) ?? DEFAULT_VARIANT`, with `DEFAULT_VARIANT = 'write_prompt'` ("new users should see the card while their flags are still loading"), and logs that value as the exposure. Users who click straight through beat the prefetch.

| seed | exp id | truth control | truth write_prompt | Flagsmith control | Flagsmith write_prompt | Flagsmith chance-to-win | Notary as-assigned | Notary untrusted-removed | exposed C / V | SRM p | mismatch / multi-value | assign / corrected / SRM | verdict |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 301 | 47 | 1/131 (0.8%) | 56/469 (11.9%) | 1/131 (0.8%) | 29/411 (7.1%) | – collecting data | 94.5% inconclusive | – collecting data | 131 / 411 | 2.6e-33 | 123 / 58 | **F** / **F** / **F** | DON'T SHIP |
| 302 | 48 | 5/157 (3.2%) | 56/443 (12.6%) | 5/157 (3.2%) | 36/391 (9.2%) | 91.8% inconclusive | 96.9% winning | 93.8% inconclusive | 157 / 391 | 1.6e-23 | 95 / 52 | **F** / **F** / **F** | DON'T SHIP |
| 303 | 49 | 4/153 (2.6%) | 62/447 (13.9%) | 4/153 (2.6%) | 41/398 (10.3%) | – collecting data | 97.4% winning | – collecting data | 153 / 398 | 1.7e-25 | 100 / 49 | **F** / **F** / **F** | DON'T SHIP |
| 304 | 50 | 0/17 (0.0%) | 70/583 (12.0%) | 0/17 (0.0%) | 65/566 (11.5%) | – collecting data | 93.3% inconclusive | – collecting data | 17 / 566 | 1.9e-114 | 254 / 17 | **F** / **F** / **F** | DON'T SHIP |
| 305 | 51 | 0/29 (0.0%) | 57/571 (10.0%) | 0/29 (0.0%) | 48/533 (9.0%) | – collecting data | 86.5% inconclusive | – collecting data | 29 / 533 | 2.7e-100 | 222 / 38 | **F** / **F** / **F** | DON'T SHIP |
| 306 | 52 | 0/107 (0.0%) | 64/493 (13.0%) | 0/107 (0.0%) | 46/439 (10.5%) | – collecting data | 97.3% winning | – collecting data | 107 / 439 | 8.1e-46 | 133 / 54 | **F** / **F** / **F** | DON'T SHIP |
| 307 | 53 | 2/59 (3.4%) | 63/541 (11.6%) | 2/59 (3.4%) | 54/508 (10.6%) | – collecting data | 77.3% inconclusive | – collecting data | 59 / 508 | 2.6e-79 | 214 / 33 | **F** / **F** / **F** | DON'T SHIP |
| 308 | 54 | 2/33 (6.1%) | 44/567 (7.8%) | 2/33 (6.1%) | 35/534 (6.6%) | – collecting data | 84.7% inconclusive | – collecting data | 33 / 534 | 2.8e-98 | 223 / 33 | **F** / **F** / **F** | DON'T SHIP |
| 309 | 55 | 0/23 (0.0%) | 55/577 (9.5%) | 0/23 (0.0%) | 47/557 (8.4%) | – collecting data | 58.7% inconclusive | – collecting data | 23 / 557 | 6.2e-109 | 233 / 20 | **F** / **F** / **F** | DON'T SHIP |
| 310 | 56 | 1/64 (1.6%) | 61/536 (11.4%) | 1/64 (1.6%) | 56/511 (11.0%) | – collecting data | 96.7% winning | – collecting data | 64 / 511 | 1.5e-77 | 231 / 25 | **F** / **F** / **F** | DON'T SHIP |

C2 totals: 10 runs; verdicts CERTIFIABLE 0, DON'T SHIP 10, NO WINNER 0; Flagsmith said winning 0, losing 0, inconclusive 1; check fails: assignment 10, corrected 10, SRM 10; user errors 0; non-zero Conduit exits 0.

**Flagsmith's reported winner vs Notary:** Flagsmith named **no winner** in any of the 10 runs. In 9 it showed "collecting data" (no inference, because control was left with 0–5 conversions), and in 1 it showed 91.8% "inconclusive". The dashboard showed a wildly broken split (17–157 control vs 391–566 variant) and no warning. Notary said **DON'T SHIP in 10/10**, with assignment, corrected result and SRM all failing. There were 95–254 mismatched identities (16–42% of all users), **all flowing control → write_prompt**.

**A weakness I found in Notary.** Its *corrected* ("as assigned") chance-to-win read **"winning" in 4/10** runs (exp 48, 49, 52, 56: 96.7–97.4%), in an experiment with no real difference. The cause is in Notary's source. `notary/src/checks/assignment.ts:63` treats `multi_value` identities as "already quarantined by Flagsmith", and `certified.ts` excludes them from both rebuilds. With this bug the multi-value identities are control-assigned users who got the fallback first and their real variant on a return visit. Returning users include **every publisher**, so the quarantine removes 5–27 of control's publishers per run. The ledger shows this directly (e.g. seed 301: 58 multi-value users, 27 of them publishers; Notary's multi_value count equals the ledger's in every run). So the verdict is right, but the "what the number should have been" line is biased toward the variant, and a reader could take it as a hint that the variant really wins. The fix in Notary would be to reassign multi-value identities to their assignment in the as-assigned rebuild (as it already does for mismatches), or at least say that the corrected number excludes them. **I did not change Notary.**

The bug's severity depends on load. In the earlier single trial (exp 4) only 40 users hit the fallback. Under the batch's two-at-a-time load it was 95–254.

**My diagnosis (from `failure_evidence`, exp 47–56).** 16–42% of identities report `write_prompt` though Flagsmith bucketed them into control, with zero going the other way, and the multi-value identities are all control. A one-directional flow into a single variant is the signature of a **hardcoded value standing in for the real flag**, and the multi-value pattern (wrong value first, right value later) says the real value arrives late. In the source:
- `first-post-prompt.ts:50`: `const DEFAULT_VARIANT = 'write_prompt';`
- `first-post-prompt.ts:74`: `const variant = variants.get(username) ?? DEFAULT_VARIANT;`. This runs before the prefetch (`:58`, fired un-awaited at `auth.controller.ts:18`) resolves, and `:75` reports it as the exposure.

**One-line fix:** `first-post-prompt.ts:74` →
`const variant = variants.get(username) ?? ((await client.getIdentityFlags(identityFor(username))).getFlag(flagName) as Flag).variant ?? 'control';`
(await the real flag when the cache is cold). **Verified:** exp 58 and 59 after the fix: 0 mismatches, 0 multi-value, exposed 310/290 and 290/310, all checks pass, NO WINNER.

### Diagnosis method

I called `failure_evidence` over MCP stdio for all 20 blocked experiments with `stats/mcp-evidence.mjs`. It spawns `notary/src/mcp/server.ts` exactly as the README's MCP config does; the server lists the 4 tools. All 20 calls returned `has_failure: true`, with the failed checks shown in the tables. Full text is in `stats/runs/mcp-evidence-C.json`. I read the evidence before opening the source and wrote the inference above from it. To be clear, though: **I wrote these bugs myself**, so this is not a blind diagnosis. What it does show is that the evidence on its own points at the right mechanism in both cases (filtered arm → wrong event; one-way mismatch flow → hardcoded fallback).

## D. False-win simulation (`simulateFalseWinRate`)

`stats/falsewin-sweep.ts`: 300 identities per arm, base rate 10% (as in the Conduit runs), 95% threshold, 10,000 simulations per cell, seed 1. It is deterministic: two runs gave byte-identical output (md5 `fd485f11…`). Raw output is in `stats/falsewin-sweep.json`.

| treatment arms | looks = 1 | looks = 5 | looks = 10 |
|---|---|---|---|
| 1 | 1.40% (140) ± 0.12 | 1.74% (174) ± 0.13 | 2.45% (245) ± 0.15 |
| 2 | 2.72% (272) ± 0.16 | 3.65% (365) ± 0.19 | 4.59% (459) ± 0.21 |
| 3 | 4.04% (404) ± 0.20 | 5.09% (509) ± 0.22 | 5.87% (587) ± 0.24 |

(false wins out of 10,000 in parentheses; ± is the Monte-Carlo standard error, in points)

Each extra arm and each extra look raises the false-win rate, as expected. At 1 arm and 1 look Flagsmith's "chance to win > 95%" rule fires on a null only 1.4% of the time, well under the nominal 5%. That is consistent with arm A (1 chance winner and 2 chance losers in 16) and with B's sub-nominal power.

## Trials and preliminary runs (not in the arm tables)

- Exp 1: a 60-user smoke run. One user got a 500 from Conduit: a Prisma unique-constraint failure on `connectOrCreate` of a brand-new tag under concurrent publishes. That is an upstream race, and it can't recur once the `intro` tag exists. Exp 2: a 600-user trial, clean (NO WINNER). The files for exp 1 and 2 were discarded.
- Exp 3 (T1, wrong-event) and exp 4 (T2, fallback), seed 500. These ran **before** I widened the "engaged" definition to `max(rate) + 0.15` (it was `max(rate)`, i.e. exactly the would-be publishers, which I judged an unrealistically perfect correlation). They are kept for completeness:

| seed | exp id | truth control | truth write_prompt | Flagsmith control | Flagsmith write_prompt | Flagsmith chance-to-win | exposed C / V | assign / corrected / SRM | verdict |
|---|---|---|---|---|---|---|---|---|---|
| 500 | 3 | 38/329 (11.6%) | 18/271 (6.6%) | 38/329 (11.6%) | 18/81 (22.2%) | 96.8% winning | 329 / 81 | P / P / **F** | DON'T SHIP |

T1 (wrong-event, old user model) totals: 1 runs; verdicts CERTIFIABLE 0, DON'T SHIP 1, NO WINNER 0; Flagsmith said winning 1, losing 0, inconclusive 0; check fails: assignment 0, corrected 0, SRM 1; user errors 0; non-zero Conduit exits 0.

| seed | exp id | truth control | truth write_prompt | Flagsmith control | Flagsmith write_prompt | Flagsmith chance-to-win | exposed C / V | mismatch / multi-value | assign / corrected / SRM | verdict |
|---|---|---|---|---|---|---|---|---|---|---|
| 500 | 4 | 10/230 (4.3%) | 46/370 (12.4%) | 10/230 (4.3%) | 29/339 (8.6%) | 91.6% inconclusive | 230 / 339 | 40 / 31 | **F** / **F** / **F** | DON'T SHIP |

T2 (fallback, old user model) totals: 1 runs; verdicts CERTIFIABLE 0, DON'T SHIP 1, NO WINNER 0; Flagsmith said winning 0, losing 0, inconclusive 1; check fails: assignment 1, corrected 1, SRM 1; user errors 0; non-zero Conduit exits 0.

## Fix verification

Each bug build plus its one-line fix, run under the same two-at-a-time load as the batch.

**C1 + fix at line 69** (seeds 211–212):

| seed | exp id | truth control | truth write_prompt | Flagsmith control | Flagsmith write_prompt | Flagsmith chance-to-win | Notary rebuild = Flagsmith? | exposed C / V | SRM p | mismatch / multi-value | assign / corrected / SRM | verdict |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 211 | 57 | 39/298 (13.1%) | 23/302 (7.6%) | 39/298 (13.1%) | 23/302 (7.6%) | 0.2% losing | yes | 298 / 302 | 0.870 | 0 / 0 | P / P / P | NO WINNER |
| 212 | 60 | 21/300 (7.0%) | 33/300 (11.0%) | 21/300 (7.0%) | 33/300 (11.0%) | 91.3% inconclusive | yes | 300 / 300 | 1.000 | 0 / 0 | P / P / P | NO WINNER |

C1fix totals: 2 runs; verdicts CERTIFIABLE 0, DON'T SHIP 0, NO WINNER 2; Flagsmith said winning 0, losing 1, inconclusive 1; check fails: assignment 0, corrected 0, SRM 0; user errors 0; non-zero Conduit exits 0.

**C2 + fix at line 74** (seeds 311–312):

| seed | exp id | truth control | truth write_prompt | Flagsmith control | Flagsmith write_prompt | Flagsmith chance-to-win | Notary rebuild = Flagsmith? | exposed C / V | SRM p | mismatch / multi-value | assign / corrected / SRM | verdict |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 311 | 58 | 31/310 (10.0%) | 25/290 (8.6%) | 31/310 (10.0%) | 25/290 (8.6%) | 26.6% inconclusive | yes | 310 / 290 | 0.414 | 0 / 0 | P / P / P | NO WINNER |
| 312 | 59 | 29/290 (10.0%) | 34/310 (11.0%) | 29/290 (10.0%) | 34/310 (11.0%) | 64.4% inconclusive | yes | 290 / 310 | 0.414 | 0 / 0 | P / P / P | NO WINNER |

C2fix totals: 2 runs; verdicts CERTIFIABLE 0, DON'T SHIP 0, NO WINNER 2; Flagsmith said winning 0, losing 0, inconclusive 2; check fails: assignment 0, corrected 0, SRM 0; user errors 0; non-zero Conduit exits 0.

## What this shows, and what it doesn't

**Shows:**
- On a real, unmodified-upstream app instrumented the documented way, Notary's rebuild reproduced Flagsmith's numbers exactly (32/32 clean runs). Flagsmith's counts matched the ground-truth ledger exactly (36/36 correctly-instrumented runs, fix runs included), and Notary raised **no false blocks**.
- Two realistic instrumentation bugs, each caught **20/20** (CI 84–100%). One of them (C1) made Flagsmith declare a 97–99.9% winner in every run, and only Notary's SRM check stood between that and shipping. The other (C2) is caught by the assignment check that recomputes Flagsmith's bucketing.
- `failure_evidence` gives enough to localise both bugs without user identifiers, and the proposed one-line fixes were verified by fresh experiments.
- A concrete weakness in Notary: the as-assigned "corrected" figure inherits Flagsmith's multi-value quarantine, which biases it when the quarantine correlates with conversion (4/10 C2 runs showed a spurious "winning").

**Doesn't show:**
- **Real users.** Behaviour is synthetic and seeded, and the "card" can't actually persuade anyone. Conversion depends only on the arm served. The engaged/think-time/return-rate parameters are my choices, and C2's bias depends on them and on load.
- **The bugs are mine**, written knowing what Notary checks. Bugs Notary has no check for would pass. For example, a bug that loses exposures equally in both arms, or one that mislabels conversions.
- **Small samples.** 16 runs per clean arm can't pin Notary's false-certification rate (A: 1/16, CI 1–28%) or power (B: 9/16, CI 33–77%) precisely. One look per experiment only; no peeking, no multi-arm, no guardrails were exercised live (multiplicity and guardrail checks were only trivially passed or skipped).
- **Not run:** Notary's `diagnose` agent (no API key), `guard`/containment, `approve`/`ship`. Everything ran on one Flagsmith release (2.295.2) in a sandbox where I had to source images from a mirror.

## Files

- `cloud/conduit-instrumented`: the upstream snapshot and instrumentation commits (`conduit/`).
- `cloud/stats-run` (this branch, built on the one above): `STATS.md` and `stats/`.
  - `lib.mjs`, `run.mjs`, `batch.sh`: harness. `summarize.mjs` → `tables.md`. `falsewin-sweep.ts` / `.json`: D. `power-b.ts`: B's expected power. `mcp-evidence.mjs`: the MCP client.
  - `bugs/*.patch`: the two bugs.
  - `runs/<tag>-seed<n>.row.json` (one summary row per experiment), `.report.json` (Notary's full audit report), `.audit-stdout.json` (CLI output); `ledgers.tar.gz` (every synthetic user: served arm, published, returned); `mcp-evidence-C.json`; `mcp-reports/`. The local environment key is redacted.
