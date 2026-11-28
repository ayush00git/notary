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
node src/cli.ts audit "$EXP" --no-refresh
```

`--no-refresh` makes Notary audit the results you just looked at in step 3. Without it,
Notary asks Flagsmith to recompute first, which Flagsmith refuses within 5 minutes of the
last refresh.

You should see something like this (from a real run):

```text
Notary audit of experiment 14 "checkout_button_mwxymehm" (running)
Flag checkout_button_mwxymehm, rollout 100%

What Flagsmith reports for "purchase", as of 2026-11-26T20:06:50.177Z:
  buy_now             346 users   24.9%  chance to win 99.8% (winning)
  control             254 users   10.2%

Checks:
  [FAIL] Reported variants match Flagsmith bucketing
         63 of 600 exposed identities (10.5%) report a variant Flagsmith's bucketing did not give them. 63 of 63 mismatches were counted in "buy_now", so the error favours that arm.
  [FAIL] Result holds once untrusted identities are corrected
         "buy_now" on checkout_purchase_mwxymehm: Flagsmith reports 99.8% chance to win (winning), but it is 83.9% (inconclusive) when every identity is counted in the variant Flagsmith assigned it.
  [FAIL] Sample ratio
         Exposures do not match the configured split (p = 0.0002: buy_now 346 vs 300 expected, control 254 vs 300 expected); assignment or exposure logging is broken, so results cannot be trusted. Flagsmith reported no SRM value for this experiment (it returns null in the standard flow), so this is the only check.
  [PASS] Multiple arms: checkout_purchase_mwxymehm
         Only one treatment arm, so the 95% bar needs no correction.
  [SKIP] Guardrails
         This experiment has no guardrail metrics.
  [PASS] False-win rate
         Run this way (1 treatment arm, results read 1 time, 300 identities per arm), an experiment with no real difference shows a winner about 1.7% of the time, against a nominal 5.0%.

Verdict: DON'T SHIP: the result cannot be trusted as it stands.
  - Failed: Reported variants match Flagsmith bucketing.
  - Failed: Result holds once untrusted identities are corrected.
  - Failed: Sample ratio.
```

How to read it:

- **First check**: about one shopper in ten was reported under "Buy now" although
  Flagsmith assigned them "Checkout". All of the errors point the same way.
- **Second check**: this is the drop. Flagsmith's 99.8% becomes 83.9% once every shopper
  is counted in the group Flagsmith assigned them. Anything under 95% means no winner is
  proven.
- **Third check**: the 50/50 split came out as 346 to 254, which chance does not explain.
  Flagsmith's own version of this check returned nothing.

Your numbers will differ from these. Each run creates a new flag, so shoppers are assigned
differently. In our runs the wrong score was between 97% and 99.8%, and the corrected one
was 49% and 84%. With no real difference it can land anywhere, and only rarely above 95%.

The command exits with 1 when the verdict is "don't ship", 0 when a winner can be
approved, and 2 when there is no winner.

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

Change the line, then repeat steps 2 to 4. Step 4 should now pass the first three checks. Revert the change afterwards: the bug
is meant to stay in the demo so the agent can find it later.

One caveat: after the fix the result is usually inconclusive, but in about 1 run in 11
Flagsmith calls "Buy now" a loser by chance at this sample size.

## The whole story in one script

`./demo.sh all` at the repository root runs the complete demo in stages:

1. **The store, as it is.** The false win, the audit, containment, and the agent's
   diagnosis. Before the fix is offered, Notary type-checks it and sends a fresh set of
   shoppers through a patched copy of the store, then audits that run.
2. **The store, fixed.** A button that really is better, which ends "CERTIFIABLE".
3. **The offers service** (`demo-offers/`), a server-side app with three offers and a
   different bug: it counts control shoppers only once they reach checkout. Reported
   variants are all correct, so it is the sample-ratio check that catches it.
4. **The offers service, fixed.** Both offers win on purchases, but one breaks payments.
   Flagsmith shows nothing for that; Notary rules that offer out and certifies the other.

It takes about 13 minutes and needs `ANTHROPIC_API_KEY` in `.env` for the diagnosis. Run
`./demo.sh` with no argument to see the stages, and `./demo.sh reset` afterwards.

## Use Notary from an AI agent

Notary is also an MCP server, so an agent such as Claude Code or Cursor can ask whether an
experiment can be trusted. Add this to the agent's MCP configuration, with the paths
relative to the repository root (or absolute):

```json
{
  "mcpServers": {
    "notary": {
      "command": "node",
      "args": ["--env-file=infra/flagsmith.env", "notary/src/mcp/server.ts"]
    }
  }
}
```

It offers four tools: `list_experiments`, `audit_experiment`, `contain_experiment` (lowers
a failing experiment's rollout to a limit you give) and `failure_evidence` (what the
failed checks measured, without user identifiers). There is no tool to approve or ship:
that stays with a person at a terminal.

## Things to know

- Flagsmith allows one results refresh per experiment every 5 minutes. If step 3 prints
  `null`, you refreshed too early or twice; create a new experiment from step 2.
- Stop the store with Ctrl+C in terminal 1. Stop Flagsmith with
  `docker compose -p flagsmith down` in `infra/`; the data is kept.
- A clean result with a real winner ends in "CERTIFIABLE". A person then approves it with
  `node src/cli.ts approve <report.json> --variant <key> --by <name>`, which asks for
  confirmation at the terminal, and `node src/cli.ts ship <certificate.json> --report
  <report.json>` completes the experiment in Flagsmith. Write the report with
  `--out reports/<name>.json`; that folder is gitignored.
