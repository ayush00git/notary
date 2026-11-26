# See Notary catch a false win

A walkthrough of the whole pipeline on your own machine: Flagsmith declares a winner that
is not real, and Notary shows why and what the number should have been.

It takes about 6 minutes, 3 of which are the synthetic shoppers running.

## What is going on

- The demo store tests two checkout buttons: "Checkout" (control) and "Buy now" (`buy_now`).
- The traffic script plants the truth: **both buttons convert the same.**
- The store has one instrumentation bug, so Flagsmith reports "Buy now" as a clear winner.
- Notary recomputes which button Flagsmith assigned each shopper, finds the ones the store
  reported wrongly, and recalculates the result.

## Before you start

Flagsmith must be running. Check with:

```sh
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:8000/health/liveness/   # expect 200
```

If it is not, start it:

```sh
cd infra && docker compose -p flagsmith up -d
```

If Docker answers "permission denied", open a new terminal (your user was added to the
`docker` group after some terminals were opened).

The steps below assume `npm install` has been run in `demo-app/` and `notary/`, and that
`demo-app/.env.local` exists. Both are already true on this machine. On a fresh checkout,
`demo-app/README.md` has the two setup commands.

## Step 1: start the store

In terminal 1, and leave it running:

```sh
cd demo-app
npm run dev
```

## Step 2: create an experiment and send 600 shoppers through the store

In terminal 2:

```sh
cd demo-app
source ../infra/flagsmith.env
mkdir -p runs
npm run -s setup > runs/setup.json
FLAG=$(jq -r .flag runs/setup.json)
EXP=$(jq -r .experiment_id runs/setup.json)
echo "flag=$FLAG experiment=$EXP"

npm run -s traffic -- --flag "$FLAG" --seed 7
```

The traffic takes about 3 minutes and drives real Chrome windows in the background. It
ends by printing totals. `errors` should be 0.

To watch one shopper by hand, open `http://localhost:5173/?flag=<the flag name>`.

## Step 3: the wrong score, as Flagsmith reports it

Still in terminal 2:

```sh
API="$FLAGSMITH_API_URL/api/v1/environments/$FLAGSMITH_ENV_KEY_DEVELOPMENT/experiments/$EXP"
AUTH="Authorization: Api-Key $FLAGSMITH_ADMIN_API_KEY"

curl -s -o /dev/null -X POST -H "$AUTH" -H 'Content-Type: application/json' -d '{}' "$API/results/refresh/"
sleep 5
curl -s -H "$AUTH" "$API/results/" | jq '.results.payload.metrics[0] | {
  users: (.variants | map_values(.n)),
  purchases: (.variants | map_values(.sum)),
  chance_buy_now_wins: .inference.buy_now.chance_to_win }'
```

You should see something like this (from a real run):

```json
{
  "users": { "buy_now": 346, "control": 254 },
  "purchases": { "buy_now": 86.0, "control": 26.0 },
  "chance_buy_now_wins": 0.9976176635874034
}
```

Flagsmith is 99.8% sure "Buy now" wins. Two things are already off: the split is 346 to
254 when it was configured as 50/50, and the truth is that the buttons convert the same.

The same result is in the dashboard at `http://localhost:8000`, under Experiments. The
login is `FLAGSMITH_ADMIN_EMAIL` and `FLAGSMITH_ADMIN_PASSWORD` in `infra/flagsmith.env`.

## Step 4: what Notary finds

```sh
cd ../notary
node scripts/verify-assignment.ts "$EXP" | jq '{
  misreported: .assignment.summary,
  chance_buy_now_wins: (.certifiedCheck.evidence.comparisons[0] | {
    flagsmith_reported: .reported.chanceToWin,
    only_removing_misreported: .untrustedRemoved.chanceToWin,
    counted_as_assigned: .asAssigned.chanceToWin }),
  verdict: .certifiedCheck.summary }'
```

You should see something like:

```json
{
  "misreported": "63 of 600 exposed identities (10.5%) report a variant Flagsmith's bucketing did not give them. 63 of 63 mismatches were counted in \"buy_now\", so the error favours that arm.",
  "chance_buy_now_wins": {
    "flagsmith_reported": 0.9976176635874034,
    "only_removing_misreported": 0.9885406297826942,
    "counted_as_assigned": 0.838544484554571
  },
  "verdict": "\"buy_now\" on checkout_purchase_...: Flagsmith reports 99.8% chance to win (winning), but it is 83.9% (inconclusive) when every identity is counted in the variant Flagsmith assigned it."
}
```

How to read it:

- **`misreported`**: about one shopper in ten was reported under "Buy now" although
  Flagsmith assigned them "Checkout". All of the errors point the same way.
- **`flagsmith_reported`**: the wrong score from step 3.
- **`only_removing_misreported`**: dropping those shoppers barely helps, because their
  correctly reported twins stay in the "Buy now" group.
- **`counted_as_assigned`**: putting every shopper back in the group Flagsmith assigned
  them removes the win. Anything under 95% means no winner is proven.

Your numbers will differ from these. Each run creates a new flag, so shoppers are assigned
differently. In our runs the wrong score was between 97% and 99.8%, and the corrected one
was 49% and 84%. With no real difference it can land anywhere, and only rarely above 95%.

## Step 5 (optional): see the bug and the fix

The bug is one line in `demo-app/src/App.tsx`, in `checkout()`:

```ts
flagsmith.trackExposureEvent(flagName, { value: variant });
```

A returning shopper can click before the flags have loaded. The button then shows its
fallback label, "Buy now", and this line reports that as their variant. Returning shoppers
buy far more often, so "Buy now" collects the best customers.

The fix is to let the SDK record the exposure, which it only does once flags have loaded:

```ts
flagsmith.getExperimentFlag(flagName);
```

Change the line, then repeat steps 2 to 4. Step 4 should now report zero misreported
shoppers and identical numbers on all three lines. Revert the change afterwards: the bug
is meant to stay in the demo so the agent can find it later.

One caveat: after the fix the result is usually inconclusive, but in about 1 run in 11
Flagsmith calls "Buy now" a loser by chance at this sample size.

## Things to know

- Flagsmith allows one results refresh per experiment every 5 minutes. If step 3 prints
  `null`, you refreshed too early or twice; create a new experiment from step 2.
- Stop the store with Ctrl+C in terminal 1. Stop Flagsmith with
  `docker compose -p flagsmith down` in `infra/`; the data is kept.
- `verify-assignment.ts` is a development script. The single `notary audit` command with
  a ship or don't-ship verdict is the next phase.
