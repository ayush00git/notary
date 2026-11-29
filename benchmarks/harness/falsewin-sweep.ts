// Part D: Notary's own false-win simulator, swept over treatment arms x looks.
//   node stats/falsewin-sweep.ts            (from the repo root, Node 24)
// Deterministic: fixed seed, no Flagsmith.

import { simulateFalseWinRate } from '../../notary/src/checks/falsewin.ts';

const IDENTITIES_PER_ARM = 300; // matches the Conduit runs (600 users, 50/50)
const BASE_RATE = 0.1; // matches the Conduit runs' true publish rate
const SIMULATIONS = 10_000;
const SEED = 1;

const rows = [];
for (const treatmentArms of [1, 2, 3]) {
  for (const looks of [1, 5, 10]) {
    const rate = simulateFalseWinRate(
      { treatmentArms, identitiesPerArm: IDENTITIES_PER_ARM, baseRate: BASE_RATE, looks },
      { simulations: SIMULATIONS, seed: SEED },
    );
    const se = Math.sqrt((rate * (1 - rate)) / SIMULATIONS);
    rows.push({ treatmentArms, looks, falseWinRate: rate, se, falseWins: Math.round(rate * SIMULATIONS) });
  }
}
console.log(JSON.stringify({ IDENTITIES_PER_ARM, BASE_RATE, SIMULATIONS, SEED, threshold: 0.95, rows }, null, 2));
