// Proof helper for the demo (not Notary): compares Flagsmith's result for a run with
// two recomputations from the raw events.
//
//   source ../infra/flagsmith.env
//   node scripts/check.mjs --setup runs/setup-xxxx.json [--no-refresh]
//
// 1. flagsmith    - Flagsmith's own result (results/refresh, then results).
// 2. reported     - the same analysis redone here from raw events, grouped by the
//                   variant each exposure REPORTED (should match 1).
// 3. drop_mismatched - as 2, without identities whose reported variant differs from
//                   the one Flagsmith's own bucketing assigns them.
// 4. by_assignment - every exposed identity grouped by the variant Flagsmith ASSIGNED
//                   (recomputed with the Node SDK's local evaluation), whatever was reported.
//
// Raw events come from the local Postgres (PG_URL, default the docker-compose database).

import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { Flagsmith } from '@flagsmith/nodejs';
import { API, admin, requireEnv, sleep } from './lib.mjs';

const { values: opt } = parseArgs({
  options: { setup: { type: 'string' }, 'no-refresh': { type: 'boolean', default: false } },
});
const { ENV_KEY, SERVER_KEY } = requireEnv();
const setup = JSON.parse(readFileSync(opt.setup, 'utf8'));
const PG_URL = process.env.PG_URL ?? 'postgresql://postgres:password@127.0.0.1:54320/flagsmith';

// Same maths as Flagsmith's api/experimentation/stats.py compare_to_control:
// relative lift of the means, delta-method standard error, normal approximation.
function compareToControl(control, treatment) {
  if (control.n < 50 || treatment.n < 50 || control.conv < 5 || treatment.conv < 5) return null;
  const mean = (a) => a.conv / a.n;
  const variance = (a) => Math.max(0, (a.conv - a.conv ** 2 / a.n) / (a.n - 1));
  const mc = mean(control), mt = mean(treatment);
  const lift = (mt - mc) / mc;
  const se = Math.sqrt(variance(treatment) / (treatment.n * mc ** 2)
    + (mt ** 2 * variance(control)) / (control.n * mc ** 4));
  return {
    lift: +lift.toFixed(4),
    ci_95: [+(lift - 1.96 * se).toFixed(4), +(lift + 1.96 * se).toFixed(4)],
    chance_to_win: +normalCdf(lift / se).toFixed(4),
  };
}
function normalCdf(z) {
  // Abramowitz-Stegun approximation of the standard normal CDF.
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989423 * Math.exp((-z * z) / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return z > 0 ? 1 - p : p;
}

function summarise(rows) {
  const arms = { control: { n: 0, conv: 0 }, buy_now: { n: 0, conv: 0 } };
  for (const r of rows) {
    arms[r.arm].n++;
    if (r.converted) arms[r.arm].conv++;
  }
  for (const a of Object.values(arms)) a.rate = a.n ? +(a.conv / a.n).toFixed(4) : null;
  return { arms, buy_now_vs_control: compareToControl(arms.control, arms.buy_now) };
}

async function flagsmithResult() {
  const base = `/environments/${ENV_KEY}/experiments/${setup.experiment_id}`;
  if (!opt['no-refresh']) await admin('POST', `${base}/results/refresh/`, {});
  for (let attempt = 0; attempt < 60; attempt++) {
    const { results } = await admin('GET', `${base}/results/`);
    // A refresh is done once the result is at least as new as the request for it.
    const fresh = results?.as_of && results.as_of >= (results.refresh_requested_at ?? '');
    if (results?.payload && (fresh || opt['no-refresh'])) {
      const metric = results.payload.metrics[0];
      return {
        as_of: results.as_of,
        srm_p_value: results.payload.srm_p_value,
        variants: metric.variants,
        inference: metric.inference,
      };
    }
    await sleep(2000);
  }
  throw new Error('Flagsmith results did not arrive');
}

async function main() {
  const db = new pg.Client({ connectionString: PG_URL });
  await db.connect();
  const exposures = await db.query(
    `SELECT identifier, array_agg(DISTINCT coalesce(value, '')) AS values, min(timestamp) AS first_exposure
       FROM experimentation_sdkexperimentationevent
      WHERE environment_key = $1 AND event = '$flag_exposure' AND feature_name = $2
      GROUP BY identifier`,
    [ENV_KEY, setup.flag],
  );
  const purchases = await db.query(
    `SELECT identifier, min(timestamp) AS first_purchase
       FROM experimentation_sdkexperimentationevent
      WHERE environment_key = $1 AND event = 'purchase' AND identifier = ANY($2)
      GROUP BY identifier`,
    [ENV_KEY, exposures.rows.map((r) => r.identifier)],
  );
  await db.end();
  const purchasedAt = new Map(purchases.rows.map((r) => [r.identifier, r.first_purchase]));

  // Flagsmith's own bucketing, evaluated locally from the environment document.
  const local = new Flagsmith({ environmentKey: SERVER_KEY, apiUrl: `${API}/api/v1/`, enableLocalEvaluation: true });
  const rows = [];
  let quarantined = 0;
  for (const e of exposures.rows) {
    if (e.values.length > 1) { quarantined++; continue; }
    const flag = (await local.getIdentityFlags(e.identifier)).getFlag(setup.flag);
    const at = purchasedAt.get(e.identifier);
    rows.push({
      id: e.identifier,
      reported: e.values[0],
      assigned: flag.variant ?? String(flag.value),
      converted: !!at && at >= e.first_exposure,
    });
  }
  await local.close?.();

  const mismatched = rows.filter((r) => r.reported !== r.assigned);
  const fs = await flagsmithResult();
  console.log(JSON.stringify({
    flag: setup.flag,
    experiment_id: setup.experiment_id,
    exposed_identities: exposures.rows.length,
    quarantined,
    mismatched: { count: mismatched.length, share: +(mismatched.length / rows.length).toFixed(4) },
    flagsmith: fs,
    reported: summarise(rows.map((r) => ({ ...r, arm: r.reported }))),
    drop_mismatched: summarise(rows.filter((r) => r.reported === r.assigned).map((r) => ({ ...r, arm: r.reported }))),
    by_assignment: summarise(rows.map((r) => ({ ...r, arm: r.assigned }))),
  }, null, 2));
}

main().catch((err) => { console.error('FAILED:', err.message); process.exit(1); });
