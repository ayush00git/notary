// Shared by the scripts: credentials, admin API calls, experiment creation,
// seeded randomness and the synthetic shoppers.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const API = (process.env.FLAGSMITH_API_URL ?? 'http://localhost:8000').replace(/\/+$/, '');

export const OFFERS = ['control', 'free_shipping', 'ten_off'];

// THE PLANTED TRUTH: how shoppers really behave, per offer they were served.
//   buy     pays with the good test card (a purchase)
//   error   pays with the declined test card (a checkout_error, no purchase)
//   abandon starts checkout, then leaves
// Whoever is left over looks at the cart page and leaves.
export const DEFAULT_RATES = {
  buy: { control: 0.1, free_shipping: 0.3, ten_off: 0.1 },
  abandon: { control: 0.2, free_shipping: 0.2, ten_off: 0.2 },
  error: { control: 0, free_shipping: 0, ten_off: 0 },
};

export function requireEnv() {
  const env = {
    ADMIN_KEY: process.env.FLAGSMITH_ADMIN_API_KEY,
    PROJECT_ID: process.env.FLAGSMITH_PROJECT_ID,
    ENV_KEY: process.env.FLAGSMITH_ENV_KEY_DEVELOPMENT,
  };
  if (!env.ADMIN_KEY || !env.PROJECT_ID || !env.ENV_KEY) {
    console.error('Missing credentials. Run: set -a; source ../infra/flagsmith.env; set +a');
    process.exit(1);
  }
  return env;
}

// Calls the Flagsmith admin API with the organisation API key.
export async function admin(method, path, body) {
  const res = await fetch(`${API}/api/v1${path}`, {
    method,
    headers: {
      Authorization: `Api-Key ${process.env.FLAGSMITH_ADMIN_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  if (!res.ok) {
    const detail = typeof json === 'string' ? json.slice(0, 400) : JSON.stringify(json);
    throw new Error(`${method} ${path} -> HTTP ${res.status}: ${detail}`);
  }
  return json;
}

// Deterministic random numbers in [0, 1) from a 32-bit seed (mulberry32).
export function seededRandom(seed) {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

// Creates a fresh three-arm offer experiment and starts it. Every run gets its
// own flag, because Flagsmith allows one active experiment per flag.
export async function createOfferExperiment() {
  const { PROJECT_ID, ENV_KEY } = requireEnv();
  const run = Date.now().toString(36);
  const flag = `checkout_offer_${run}`;

  // The flag's own value is the control (no offer); the two offers are keyed variations.
  const feature = await admin('POST', `/projects/${PROJECT_ID}/features/`, {
    name: flag, type: 'MULTIVARIATE', initial_value: 'control', default_enabled: true,
  });
  const options = {};
  for (const key of ['free_shipping', 'ten_off']) {
    const option = await admin('POST', `/projects/${PROJECT_ID}/features/${feature.id}/mv-options/`, {
      feature: feature.id, type: 'unicode', string_value: key, key, default_percentage_allocation: 0,
    });
    options[key] = option.id;
  }

  // Primary metric: did the shopper buy? Guardrail: did their payment fail?
  const purchase = await admin('POST', `/environments/${ENV_KEY}/experiment-metrics/`, {
    name: `offers_purchase_${run}`, aggregation: 'occurrence', direction: 'up',
    definition: { version: 1, event: 'purchase' },
  });
  const checkoutError = await admin('POST', `/environments/${ENV_KEY}/experiment-metrics/`, {
    name: `offers_checkout_error_${run}`, aggregation: 'occurrence', direction: 'down',
    definition: { version: 1, event: 'checkout_error' },
  });

  // Everyone enters (100% rollout): 33% free_shipping, 33% ten_off, control gets the other 34%.
  const experiment = await admin('POST', `/environments/${ENV_KEY}/experiments/`, {
    feature: feature.id,
    name: flag,
    hypothesis: 'A checkout offer (free shipping or 10% off) makes more shoppers buy, without more failed payments.',
    metrics: [
      { metric: purchase.id, expected_direction: 'increase' },
      { metric: checkoutError.id, expected_direction: 'not_increase' },
    ],
    experiment_rollout: {
      enabled: true,
      rollout_percentage: 100,
      feature_state_value: { type: 'string', value: 'control' },
      multivariate_feature_state_values: [
        { multivariate_feature_option: options.free_shipping, percentage_allocation: 33 },
        { multivariate_feature_option: options.ten_off, percentage_allocation: 33 },
      ],
    },
  });
  const started = await admin('POST', `/environments/${ENV_KEY}/experiments/${experiment.id}/start/`, {});

  return {
    run,
    flag,
    feature_id: feature.id,
    option_ids: options,
    metric_ids: { purchase: purchase.id, checkout_error: checkoutError.id },
    experiment_id: experiment.id,
    status: started.status,
    split: { control: 34, free_shipping: 33, ten_off: 33 },
  };
}

// "control=0.1,ten_off=0.2" laid over the defaults for one kind of rate.
export function parseRates(text, defaults, name) {
  const rates = { ...defaults };
  if (!text) return rates;
  for (const part of text.split(',')) {
    const [offer, value] = part.split('=');
    const rate = Number(value);
    if (!OFFERS.includes(offer) || !Number.isFinite(rate) || rate < 0 || rate > 1) {
      throw new Error(`--${name}: expected offer=rate pairs like control=0.1,ten_off=0.2, got "${part}"`);
    }
    rates[offer] = rate;
  }
  return rates;
}

// The options traffic.mjs and run.mjs share.
export const TRAFFIC_OPTIONS = {
  users: { type: 'string', default: '900' },
  seed: { type: 'string', default: '1' },
  concurrency: { type: 'string', default: '16' },
  buy: { type: 'string' },
  abandon: { type: 'string' },
  error: { type: 'string' },
  out: { type: 'string' },
};

export function trafficConfig(values) {
  const config = {
    users: Number(values.users),
    seed: Number(values.seed),
    concurrency: Number(values.concurrency),
    rates: {
      buy: parseRates(values.buy, DEFAULT_RATES.buy, 'buy'),
      abandon: parseRates(values.abandon, DEFAULT_RATES.abandon, 'abandon'),
      error: parseRates(values.error, DEFAULT_RATES.error, 'error'),
    },
  };
  for (const key of ['users', 'seed', 'concurrency']) {
    if (!Number.isInteger(config[key]) || config[key] < (key === 'seed' ? 0 : 1)) {
      throw new Error(`--${key} must be a whole number`);
    }
  }
  for (const offer of OFFERS) {
    const total = config.rates.buy[offer] + config.rates.abandon[offer] + config.rates.error[offer];
    if (total > 1) throw new Error(`buy + abandon + error for ${offer} is ${total}, more than 1`);
  }
  return config;
}

// What a shopper does, from their dice roll and the offer the service returned.
function outcomeFor(roll, offer, rates) {
  const buy = rates.buy[offer] ?? 0;
  const error = rates.error[offer] ?? 0;
  const abandon = rates.abandon[offer] ?? 0;
  if (roll < buy) return 'purchased';
  if (roll < buy + error) return 'declined';
  if (roll < buy + error + abandon) return 'abandoned';
  return 'left';
}

async function call(url, method, path, body) {
  const res = await fetch(`${url}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json() };
}

// Sends synthetic shoppers through the offers service over HTTP and returns the
// ledger of what really happened. Shopper identifiers carry the flag's run
// suffix, so every experiment gets shoppers Flagsmith has never seen.
export async function sendShoppers({ url, flag, users, seed, concurrency, rates }) {
  const base = url.replace(/\/+$/, '');
  const prefix = `offer_shopper_${flag.replace(/^checkout_offer_/, '')}_s${seed}`;

  // Every shopper's dice roll is drawn up front, so the outcome depends only on
  // the seed and the offer served, never on the order requests finish in.
  const random = seededRandom(seed);
  const rolls = Array.from({ length: users }, () => random());
  const shoppers = new Array(users);
  const startedAt = Date.now();

  async function shop(index) {
    const id = `${prefix}_${index}`;
    const offerResponse = await call(base, 'GET', `/api/offer?user=${encodeURIComponent(id)}`);
    if (offerResponse.status !== 200) throw new Error(`GET /api/offer -> HTTP ${offerResponse.status}`);
    const offer = offerResponse.json.offer;
    const outcome = outcomeFor(rolls[index], offer, rates);
    if (outcome === 'left') return { id, offer, outcome };

    const checkout = await call(base, 'POST', '/api/checkout', { user: id });
    if (checkout.status !== 200) throw new Error(`POST /api/checkout -> HTTP ${checkout.status}`);
    if (outcome === 'abandoned') return { id, offer, outcome };

    const card = outcome === 'purchased' ? '4242' : '0002';
    const expected = outcome === 'purchased' ? 200 : 402;
    const payment = await call(base, 'POST', '/api/pay', { user: id, card });
    if (payment.status !== expected) throw new Error(`POST /api/pay (${card}) -> HTTP ${payment.status}`);
    return { id, offer, outcome };
  }

  let next = 0;
  async function worker() {
    while (next < users) {
      const index = next++;
      try {
        shoppers[index] = await shop(index);
      } catch (error) {
        shoppers[index] = { id: `${prefix}_${index}`, error: String(error.message ?? error) };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, users) }, worker));

  const byOffer = {};
  let errors = 0;
  for (const shopper of shoppers) {
    if (shopper.error) { errors += 1; continue; }
    const arm = (byOffer[shopper.offer] ??= {
      users: 0, left: 0, abandoned: 0, purchased: 0, declined: 0, started_checkout: 0,
    });
    arm.users += 1;
    arm[shopper.outcome] += 1;
    if (shopper.outcome !== 'left') arm.started_checkout += 1;
  }

  return {
    schema: 'notary-offers-ledger/1',
    flag,
    config: { url: base, users, seed, concurrency, rates },
    elapsed_ms: Date.now() - startedAt,
    totals: { users, errors, by_offer: byOffer },
    users: shoppers,
  };
}
