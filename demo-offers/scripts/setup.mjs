// Creates a fresh checkout-offer experiment on the local Flagsmith and starts it.
//
//   set -a; source ../infra/flagsmith.env; set +a
//   npm run setup
//
// Prints JSON: { run, flag, feature_id, option_ids, metric_ids, experiment_id, status, split }.

import { createOfferExperiment } from './lib.mjs';

console.log(JSON.stringify(await createOfferExperiment(), null, 2));
