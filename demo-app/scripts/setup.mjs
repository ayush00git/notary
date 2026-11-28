// Creates a fresh checkout-button experiment on the local Flagsmith and starts it.
//
//   source ../infra/flagsmith.env && npm run setup
//
// Prints JSON: { run, flag, feature_id, option_id, metric_id, experiment_id, status, app_url }.
// Every run gets its own flag, because Flagsmith allows one active experiment per flag.
//
//   npm run setup -- --browse
//
// does the same once on the flag "checkout_button", the one the store uses when its
// address has no ?flag=. After that http://localhost:5173/ works for looking around.

import { admin, requireEnv } from './lib.mjs';

const { PROJECT_ID, ENV_KEY } = requireEnv();
const run = Date.now().toString(36);
const browse = process.argv.includes('--browse');
const FLAG = browse ? 'checkout_button' : `checkout_button_${run}`;

// The flag's own value is the control; "buy_now" is the one keyed variation.
const feature = await admin('POST', `/projects/${PROJECT_ID}/features/`, {
  name: FLAG, type: 'MULTIVARIATE', initial_value: 'control', default_enabled: true,
});
const option = await admin('POST', `/projects/${PROJECT_ID}/features/${feature.id}/mv-options/`, {
  feature: feature.id, type: 'unicode', string_value: 'buy_now', key: 'buy_now',
  default_percentage_allocation: 0,
});

// The success metric: did the shopper send a "purchase" event after seeing the button?
const metric = await admin('POST', `/environments/${ENV_KEY}/experiment-metrics/`, {
  name: `checkout_purchase_${run}`, aggregation: 'occurrence', direction: 'up',
  definition: { version: 1, event: 'purchase' },
});

// Everyone enters (100% rollout), split 50/50 between control and buy_now.
const experiment = await admin('POST', `/environments/${ENV_KEY}/experiments/`, {
  feature: feature.id,
  name: `checkout_button_${run}`,
  hypothesis: 'A "Buy now" button converts better than "Checkout".',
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

console.log(JSON.stringify({
  run,
  flag: FLAG,
  feature_id: feature.id,
  option_id: option.id,
  metric_id: metric.id,
  experiment_id: experiment.id,
  status: started.status,
  app_url: browse ? 'http://localhost:5173/' : `http://localhost:5173/?flag=${FLAG}`,
}, null, 2));
