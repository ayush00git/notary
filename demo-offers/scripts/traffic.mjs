// Sends synthetic shoppers through a running offers service.
//
//   node scripts/traffic.mjs --url http://localhost:8787 --flag <flag> [--users 900] [--seed 1]
//        [--buy control=0.1,free_shipping=0.3,ten_off=0.1] [--abandon ...] [--error ...]
//        [--concurrency 16] [--out runs/<flag>-seed<seed>.json]
//
// The planted truth (the default rates) is in lib.mjs. Writes the ledger and
// prints the totals per offer.

import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { sendShoppers, TRAFFIC_OPTIONS, trafficConfig, writeJson } from './lib.mjs';

const { values } = parseArgs({
  options: { ...TRAFFIC_OPTIONS, url: { type: 'string' }, flag: { type: 'string' } },
});
if (!values.url || !values.flag) {
  console.error('Usage: node scripts/traffic.mjs --url <server> --flag <flag> [--users 900] [--seed 1] [--out file]');
  process.exit(1);
}

const config = trafficConfig(values);
const ledger = await sendShoppers({ url: values.url, flag: values.flag, ...config });

const out = values.out ?? fileURLToPath(new URL(`../runs/${values.flag}-seed${config.seed}.json`, import.meta.url));
writeJson(out, ledger);
console.log(JSON.stringify({ ledger: out, elapsed_ms: ledger.elapsed_ms, totals: ledger.totals }, null, 2));
if (ledger.totals.errors > 0) process.exit(1);
