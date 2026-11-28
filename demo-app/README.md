# Demo store

A one-page store with one A/B-tested checkout button, used as the subject of Notary's demo.
A Flagsmith multivariate flag decides the button label: control "Checkout" (the flag's own
value) or variant `buy_now` "Buy now". The success metric is a `purchase` event.

The scripts create a fresh experiment and drive synthetic shoppers through the real app in
a real browser. The traffic plants the truth: both buttons convert the same unless you say
otherwise.

## Requirements

- The local Flagsmith from `../infra` running on http://localhost:8000
- Node 20+, and Google Chrome at `/usr/bin/google-chrome` (Playwright uses it, so no
  browser download is needed)

```sh
cd demo-app
npm install
source ../infra/flagsmith.env
printf 'VITE_FLAGSMITH_ENV_KEY=%s\n' "$FLAGSMITH_ENV_KEY_DEVELOPMENT" > .env.local   # gitignored
```

## Run

```sh
npm run dev                                   # terminal 1: the store on http://localhost:5173
source ../infra/flagsmith.env
npm run setup > runs/setup.json               # new flag + metric + experiment, started; prints JSON
npm run traffic -- --flag "$(node -p "require('./runs/setup.json').flag")" --seed 1
node scripts/check.mjs --setup runs/setup.json  # Flagsmith's result vs recomputations
```

Open the store by hand at `http://localhost:5173/?flag=<flag name>`. The flag name is in
the URL because Flagsmith allows only one running experiment per flag, so every run gets a
new flag.

To just look around, run `npm run setup -- --browse` once. It starts an experiment on the
flag `checkout_button`, which the store uses when its address has no `?flag=`, so plain
`http://localhost:5173/` works. Without that, an address with no flag shows every shopper
"Buy now". Use **Sign out** in the top bar to sign in as someone else and see their button.

`setup` prints `{ run, flag, feature_id, option_id, metric_id, experiment_id, status, app_url }`.

### Traffic options

| option | default | meaning |
| --- | --- | --- |
| `--users` | 600 | shoppers |
| `--seed` | 1 | the same seed gives the same shoppers and the same choices |
| `--returning` | 0.25 | share of shoppers already signed in, with a saved cart |
| `--rate-new` | 0.08 | purchase rate of new shoppers |
| `--rate-returning` | 0.5 | purchase rate of returning shoppers |
| `--lift-buy-now` | 1 | multiplier on the purchase rate when the page showed "Buy now" |
| `--concurrency` | 16 | browser contexts at once (20 runs 600 shoppers in about 2.7 min) |

Requests to Flagsmith's flag endpoints are delayed 300-1200 ms per shopper to stand in for
a phone network. New shoppers sign in, add the mug and look around for 0.6-2 s. Returning
shoppers land on their cart and press the button after 0.15-0.9 s.

## Ledger (`runs/<flag>-seed<seed>.json`, schema `notary-demo-ledger/1`)

```jsonc
{
  "schema": "notary-demo-ledger/1",
  "flag": "checkout_button_xxxx",
  "config": { "users": 600, "seed": 1, "returning_share": 0.25, "rate_new": 0.08,
              "rate_returning": 0.5, "lift_buy_now": 1, "concurrency": 20,
              "flags_latency_ms": [300, 1200] },
  "elapsed_ms": 160970,
  "totals": { "users": 600, "errors": 0, "returning": 146, "flags_not_loaded_at_click": 105,
              "purchases": 104,
              "by_rendered": { "control": { "users": 249, "purchases": 32 },
                               "buy_now": { "users": 351, "purchases": 72 } } },
  "users": [
    { "id": "checkout_shopper_xxxx_s1_0",   // the Flagsmith identity
      "returning": true,                     // came back signed in with a saved cart
      "rendered": "buy_now",                 // the label on screen when they pressed it
      "flags_loaded_at_click": false,        // had the SDK received flags from the server yet?
      "purchased": true,
      "flags_latency_ms": 913 }
    // a shopper whose page failed has { id, returning, error } instead
  ]
}
```

`rendered` is read in the same in-page step as the click, so it is exactly what the shopper
saw. The variant Flagsmith *assigned* is deliberately not in the ledger: recomputing it is
Notary's job. `scripts/check.mjs` does it with the Node SDK's local evaluation.
