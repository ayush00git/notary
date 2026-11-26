// Phase 1 smoke test.
//
// Creates a multivariate flag, a metric and an experiment on a local Flagsmith,
// sends synthetic traffic with a PLANTED conversion rate per variant through the
// official Node SDK, then reads Flagsmith's results back and compares them with
// what was actually sent.
//
// Usage:  source ../infra/flagsmith.env && node phase1.mjs [identities]
//
// Nothing here is Notary itself; it only answers "do events go in and do
// results come out, and do the numbers match?".

import { Flagsmith } from '@flagsmith/nodejs';

const API = process.env.FLAGSMITH_API_URL ?? 'http://localhost:8000';
const ADMIN_KEY = process.env.FLAGSMITH_ADMIN_API_KEY;
const PROJECT_ID = process.env.FLAGSMITH_PROJECT_ID;
const ENV_KEY = process.env.FLAGSMITH_ENV_KEY_DEVELOPMENT;
const EVENTS_URL = process.env.FLAGSMITH_EVENTS_URL ?? `${API}/api/`;

if (!ADMIN_KEY || !PROJECT_ID || !ENV_KEY) {
  console.error('Missing credentials. Run: source ../infra/flagsmith.env');
  process.exit(1);
}

const IDENTITIES = Number(process.argv[2] ?? 600);
const CONCURRENCY = 8;
// The planted truth: what the synthetic users actually do.
const PLANTED = { control: 0.10, buy_now: 0.20 };

const run = Date.now().toString(36);
const FLAG = `smoke_checkout_${run}`;
const EVENT = `smoke_purchase_${run}`;

// Deterministic PRNG so a run can be reproduced from its seed.
function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const SEED = 20261126;
const rand = mulberry32(SEED);

async function admin(method, path, body) {
  const res = await fetch(`${API}/api/v1${path}`, {
    method,
    headers: { Authorization: `Api-Key ${ADMIN_KEY}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  if (!res.ok) {
    throw new Error(`${method} ${path} -> HTTP ${res.status}: ${typeof json === 'string' ? json.slice(0, 400) : JSON.stringify(json)}`);
  }
  return json;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];

async function main() {
  const timings = {};
  let t0 = Date.now();

  // 1. Flag with one keyed variation. The flag's own value is the control.
  const feature = await admin('POST', `/projects/${PROJECT_ID}/features/`, {
    name: FLAG, type: 'MULTIVARIATE', initial_value: 'control', default_enabled: true,
  });
  const option = await admin('POST', `/projects/${PROJECT_ID}/features/${feature.id}/mv-options/`, {
    feature: feature.id, type: 'unicode', string_value: 'buy_now', key: 'buy_now',
    default_percentage_allocation: 0,
  });

  // 2. Metric and experiment.
  const metric = await admin('POST', `/environments/${ENV_KEY}/experiment-metrics/`, {
    name: `Smoke purchase ${run}`, aggregation: 'occurrence', direction: 'up',
    definition: { version: 1, event: EVENT },
  });
  const experiment = await admin('POST', `/environments/${ENV_KEY}/experiments/`, {
    feature: feature.id,
    name: `Smoke test ${run}`,
    hypothesis: 'Planted: buy_now converts at 20% against 10% for control.',
    metrics: [{ metric: metric.id, expected_direction: 'increase' }],
    experiment_rollout: {
      enabled: true,
      rollout_percentage: 100,
      feature_state_value: { type: 'string', value: 'control' },
      multivariate_feature_state_values: [
        { multivariate_feature_option: option.id, percentage_allocation: 50 },
      ],
    },
  });
  const started = await admin('POST', `/environments/${ENV_KEY}/experiments/${experiment.id}/start/`, {});
  timings.setup_ms = Date.now() - t0;
  console.log(`setup: flag=${FLAG} (id ${feature.id}) experiment=${experiment.id} status=${started.status}`);

  // 3. Synthetic traffic through the official SDK.
  const flagsmith = new Flagsmith({
    environmentKey: ENV_KEY,
    apiUrl: `${API}/api/v1/`,
    enableEvents: true,
    eventProcessorConfig: { eventsApiUrl: EVENTS_URL },
  });

  const sent = { exposures: {}, conversions: {} };
  const latencies = [];
  const errors = [];
  const ids = Array.from({ length: IDENTITIES }, (_, i) => `smoke_${run}_${i}`);
  // Draw each user's "would convert" roll up front so results don't depend on request order.
  const rolls = ids.map(() => rand());

  t0 = Date.now();
  let next = 0;
  async function worker() {
    while (next < ids.length) {
      const i = next++;
      const id = ids[i];
      const s = performance.now();
      try {
        const flag = await flagsmith.getExperimentFlag(FLAG, id);
        latencies.push(performance.now() - s);
        const variant = flag.variant ?? String(flag.value);
        sent.exposures[variant] = (sent.exposures[variant] ?? 0) + 1;
        if (rolls[i] < (PLANTED[variant] ?? 0)) {
          flagsmith.trackEvent(EVENT, { identifier: id });
          sent.conversions[variant] = (sent.conversions[variant] ?? 0) + 1;
        }
      } catch (err) {
        latencies.push(performance.now() - s);
        errors.push(String(err?.message ?? err).slice(0, 200));
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  await flagsmith.close(); // flush buffered events
  timings.traffic_ms = Date.now() - t0;

  latencies.sort((a, b) => a - b);
  const latency = {
    requests: latencies.length,
    p50_ms: Math.round(pct(latencies, 50)),
    p95_ms: Math.round(pct(latencies, 95)),
    max_ms: Math.round(latencies[latencies.length - 1]),
    over_1s: latencies.filter((l) => l > 1000).length,
  };

  // 4. Ask Flagsmith for results. Events are written asynchronously, so retry briefly.
  t0 = Date.now();
  const base = `/environments/${ENV_KEY}/experiments/${experiment.id}`;
  let refresh;
  try { refresh = await admin('POST', `${base}/results/refresh/`, {}); } catch (e) { refresh = { error: e.message }; }
  let results = null;
  for (let attempt = 0; attempt < 30; attempt++) {
    results = await admin('GET', `${base}/results/`);
    const payload = results?.results?.payload ?? results?.payload ?? results;
    if (payload && (payload.metrics?.length || payload.srm_p_value !== undefined)) break;
    await sleep(2000);
  }
  let exposures = null;
  try {
    await admin('POST', `${base}/exposures/refresh/`, {});
    for (let attempt = 0; attempt < 15; attempt++) {
      exposures = await admin('GET', `${base}/exposures/`);
      if (exposures && JSON.stringify(exposures).length > 40) break;
      await sleep(2000);
    }
  } catch (e) { exposures = { error: e.message }; }
  timings.results_ms = Date.now() - t0;

  console.log(JSON.stringify({
    run, seed: SEED, flag: FLAG, experiment_id: experiment.id, identities: IDENTITIES,
    planted_rates: PLANTED, sent, sdk_errors: { count: errors.length, sample: errors.slice(0, 3) },
    latency, timings, refresh_response: refresh, results, exposures,
  }, null, 2));
}

main().catch((err) => { console.error('FAILED:', err.message); process.exit(1); });
