// Drives synthetic shoppers through the real store in a real browser (installed Chrome).
//
//   npm run dev                      # in another terminal
//   node scripts/traffic.mjs --flag checkout_button_xxxx [--users 600] [--seed 1]
//
// The PLANTED TRUTH lives here, not in the app: each shopper decides whether to buy
// from their own intent (returning shoppers buy more often than new ones), times a
// lift for the button they actually saw. The default lift is 1, i.e. both buttons
// convert the same.
//
// Options (all optional except --flag):
//   --users 600            number of shoppers
//   --seed 1               makes the run reproducible
//   --returning 0.25       share of shoppers who come back already signed in, with a saved cart
//   --rate-new 0.08        purchase rate of new shoppers
//   --rate-returning 0.5   purchase rate of returning shoppers
//   --lift-buy-now 1       multiplier on the purchase rate when the page showed "Buy now"
//   --concurrency 16       browser contexts at once
//   --url http://localhost:5173
//   --out runs/<flag>-seed<seed>.json
//
// Network: every request to Flagsmith's flag endpoints is delayed by 300-1200 ms
// (seeded per shopper) to stand in for a real mobile connection. Event uploads are
// not delayed.
//
// Prints a summary and writes the ledger (see README.md for its shape).

import { chromium } from 'playwright-core';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { seededRandom, sleep } from './lib.mjs';

const { values: opt } = parseArgs({
  options: {
    flag: { type: 'string' },
    users: { type: 'string', default: '600' },
    seed: { type: 'string', default: '1' },
    returning: { type: 'string', default: '0.25' },
    'rate-new': { type: 'string', default: '0.08' },
    'rate-returning': { type: 'string', default: '0.5' },
    'lift-buy-now': { type: 'string', default: '1' },
    concurrency: { type: 'string', default: '16' },
    url: { type: 'string', default: 'http://localhost:5173' },
    out: { type: 'string' },
  },
});
if (!opt.flag) {
  console.error('Usage: node scripts/traffic.mjs --flag <flag name> [--users N] [--seed S]');
  process.exit(1);
}

const config = {
  users: Number(opt.users),
  seed: Number(opt.seed),
  returning_share: Number(opt.returning),
  rate_new: Number(opt['rate-new']),
  rate_returning: Number(opt['rate-returning']),
  lift_buy_now: Number(opt['lift-buy-now']),
  concurrency: Number(opt.concurrency),
  flags_latency_ms: [300, 1200],
};
const FLAG = opt.flag;
const OUT = opt.out ?? `runs/${FLAG}-seed${config.seed}.json`;
const VARIANT_BY_LABEL = { Checkout: 'control', 'Buy now': 'buy_now' };

// Everything random about one shopper, drawn up front from the seed so a rerun
// with the same seed makes the same shoppers and the same choices.
function planShopper(i) {
  const rand = seededRandom(config.seed * 1_000_003 + i);
  const [lo, hi] = config.flags_latency_ms;
  return {
    id: `checkout_shopper_${FLAG.replace(/^checkout_button_/, '')}_s${config.seed}_${i}`,
    returning: rand() < config.returning_share,
    flagsLatencyMs: Math.round(lo + rand() * (hi - lo)),
    // Returning shoppers know where the button is; new shoppers look around first.
    thinkMs: { returning: 150 + rand() * 750, fresh: 600 + rand() * 1400 },
    purchaseRoll: rand(),
  };
}

async function visit(browser, plan) {
  const context = await browser.newContext();
  try {
    // Slow down only Flagsmith's flag endpoints, like a real phone network would.
    await context.route(/\/api\/v1\/(flags|identities)\//, async (route) => {
      await sleep(plan.flagsLatencyMs);
      await route.continue();
    });
    if (plan.returning) {
      // A returning shopper signed in on an earlier visit and left the mug in the cart.
      await context.addInitScript((session) => {
        localStorage.setItem('store.session', JSON.stringify(session));
      }, { userId: plan.id, cart: ['mug'] });
    }

    const page = await context.newPage();
    await page.goto(`${opt.url}/?flag=${encodeURIComponent(FLAG)}`);

    if (plan.returning) {
      await page.getByTestId('checkout').waitFor();
      await sleep(plan.thinkMs.returning);
    } else {
      await page.getByTestId('user-id').fill(plan.id);
      await page.getByTestId('sign-in').click();
      await page.getByTestId('add').click();
      await page.getByTestId('checkout').waitFor();
      await sleep(plan.thinkMs.fresh);
    }

    // Read the button and press it in one step inside the page, so the label we
    // record is exactly the one on screen when the click happened.
    const { label, flagsSource } = await page.evaluate(() => {
      const button = document.querySelector('[data-testid="checkout"]');
      const seen = {
        label: button.getAttribute('data-label'),
        flagsSource: document.querySelector('main').getAttribute('data-flags-source'),
      };
      button.click();
      return seen;
    });

    const rendered = VARIANT_BY_LABEL[label];
    const baseRate = plan.returning ? config.rate_returning : config.rate_new;
    const rate = baseRate * (rendered === 'buy_now' ? config.lift_buy_now : 1);
    const purchased = plan.purchaseRoll < rate;

    await page.getByTestId(purchased ? 'place-order' : 'not-now').click();
    await page.getByTestId('done').waitFor(); // the app flushes its events before showing this

    return {
      id: plan.id,
      returning: plan.returning,
      rendered,
      flags_loaded_at_click: flagsSource === 'SERVER',
      purchased,
      flags_latency_ms: plan.flagsLatencyMs,
    };
  } finally {
    await context.close();
  }
}

async function main() {
  const started = Date.now();
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const plans = Array.from({ length: config.users }, (_, i) => planShopper(i));
  const users = new Array(plans.length);
  let next = 0;
  let finished = 0;

  async function worker() {
    while (next < plans.length) {
      const i = next++;
      try {
        users[i] = await visit(browser, plans[i]);
      } catch (err) {
        // A shopper whose page failed to load (dev server busy) never clicked anything,
        // so nothing reached Flagsmith; they stay in the ledger with the error.
        users[i] = { id: plans[i].id, returning: plans[i].returning, error: String(err.message ?? err).split('\n')[0].slice(0, 200) };
      }
      finished++;
      if (finished % 100 === 0) process.stderr.write(`  ${finished}/${plans.length} shoppers\n`);
    }
  }
  await Promise.all(Array.from({ length: config.concurrency }, worker));
  await browser.close();

  const totals = { users: users.length, errors: 0, returning: 0, flags_not_loaded_at_click: 0, purchases: 0, by_rendered: {} };
  for (const u of users) {
    if (u.error) { totals.errors++; continue; }
    if (u.returning) totals.returning++;
    if (!u.flags_loaded_at_click) totals.flags_not_loaded_at_click++;
    if (u.purchased) totals.purchases++;
    const bucket = (totals.by_rendered[u.rendered] ??= { users: 0, purchases: 0 });
    bucket.users++;
    if (u.purchased) bucket.purchases++;
  }

  const ledger = {
    schema: 'notary-demo-ledger/1',
    flag: FLAG,
    config,
    elapsed_ms: Date.now() - started,
    totals,
    users,
  };
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(ledger, null, 2));
  console.log(JSON.stringify({ ledger: OUT, elapsed_ms: ledger.elapsed_ms, totals }, null, 2));
}

main().catch((err) => { console.error('FAILED:', err.message); process.exit(1); });
