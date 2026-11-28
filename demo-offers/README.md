# Camp Store offers service

A small server-side service (Node, TypeScript, the Flagsmith Node SDK) that decides which
checkout offer a shopper sees. It is the second subject for Notary's demo, next to
`demo-app`: a three-arm experiment, a guardrail metric, and a different kind of bug.

The experiment is one multivariate flag: `control` (no offer, the flag's own value) and the
keyed variations `free_shipping` and `ten_off`, split 34 / 33 / 33 at 100% rollout.

| metric | event | role |
| --- | --- | --- |
| purchase | `purchase` | primary, expected to increase |
| checkout error | `checkout_error` | guardrail, must not increase (`direction: down`, `expected_direction: not_increase`) |

## Endpoints

| | |
| --- | --- |
| `GET /health` | liveness |
| `GET /api/offer?user=<id>` | `{ user, offer, banner }`, offer is `control`, `free_shipping` or `ten_off` |
| `POST /api/checkout` `{ user }` | starts checkout, returns the total with the offer applied |
| `POST /api/pay` `{ user, card }` | card `4242` pays and records `purchase`; card `0002` is declined, records `checkout_error`, answers 402 |

`OFFER_FLAG` names the flag, `PORT` the port. On SIGTERM the service finishes open requests,
flushes its buffered events and exits.

## The planted truth

The synthetic shoppers (`scripts/lib.mjs`, `DEFAULT_RATES`) behave like this, per offer served:

| | control | free_shipping | ten_off |
| --- | --- | --- | --- |
| buy (pays with `4242`) | 10% | 30% | 10% |
| abandon (starts checkout, leaves) | 20% | 20% | 20% |
| error (pays with `0002`, declined) | 0% | 0% | 0% |

So free shipping really works, 10% off does nothing, and nothing causes payment errors.
Each shopper's dice roll is drawn up front from the seed, so a run is reproducible.

## The planted bug

`src/` is committed with one fault: the exposure is recorded at a different point of the
funnel for control than for the offers.

- `src/offers.ts`, `showOffer`: records the exposure only when there is a banner, so only
  for `free_shipping` and `ten_off`.
- `src/checkout.ts`, `startCheckout`: records the exposure for `control`, at checkout
  ("that is where they see the regular price").

Only the control shoppers who start checkout are counted: about 90 identities instead of
about 300, with a purchase rate near 33% instead of 10%. Both offers look worse than they
are. Every reported variant is correct, so Notary's assignment check passes; the sample
ratio check is the one that fails.

The fix: record the exposure for every enrolled shopper in the offer handler and drop the
one at checkout.

```diff
--- src/offers.ts
-  if (banner) flags.markSeen(decision);
+  flags.markSeen(decision);
--- src/checkout.ts
-  if (decision.offer === 'control') flags.markSeen(decision);
```

Nothing under `src/` says any of this; the comments there give the reasoning a developer
would have had.

## Run

Needs the local Flagsmith from `../infra` on http://localhost:8000 and Node 24.

```sh
cd demo-offers
npm install
set -a; source ../infra/flagsmith.env; set +a

node scripts/run.mjs            # whole run; the last line of stdout is the experiment id
cd ../notary && node src/cli.ts audit <experiment id>
```

`run.mjs` creates a new flag and experiment, starts the service on a free port, sends 900
shoppers, stops the service with SIGTERM and prints a JSON summary, then the experiment id
on the last line. The ledger and the summary are written to `runs/`.

Step by step instead:

```sh
npm run setup                                    # prints { run, flag, experiment_id, ... }
OFFER_FLAG=<flag> PORT=8787 npm start            # another terminal
npm run traffic -- --url http://localhost:8787 --flag <flag>
```

Traffic options (also accepted by `run.mjs`): `--users 900`, `--seed 1`, `--concurrency 16`,
`--out <file>`, and the rates as `offer=rate` pairs laid over the defaults:

```sh
node scripts/run.mjs --buy ten_off=0.2 --error ten_off=0.07   # 10% off sells, but breaks payments
```

Flagsmith refreshes an experiment's results once per 5 minutes, so audit once after the run
and use `--no-refresh` for repeats.
