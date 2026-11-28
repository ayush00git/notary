// One whole run: new experiment -> start the service -> shoppers -> stop the
// service (which flushes its events) -> summary.
//
//   set -a; source ../infra/flagsmith.env; set +a
//   node scripts/run.mjs [--users 900] [--seed 1] [--buy ...] [--abandon ...] [--error ...]
//
// The LAST line of stdout is the new experiment id and nothing else. Progress
// goes to stderr, the JSON summary to stdout before the id.
//
// Paths are resolved from this file, so the script works from any working
// directory and from a copy of this directory.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createOfferExperiment, sendShoppers, sleep, TRAFFIC_OPTIONS, trafficConfig, writeJson } from './lib.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const log = (message) => console.error(`[run] ${message}`);

async function freePort() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  return port;
}

async function waitForHealth(url, server) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (server.exitCode !== null) throw new Error(`The service exited with code ${server.exitCode} before it was ready.`);
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) return;
    } catch { /* not listening yet */ }
    await sleep(100);
  }
  throw new Error('The service did not answer /health within 10 seconds.');
}

const { values } = parseArgs({ options: TRAFFIC_OPTIONS });
const config = trafficConfig(values);

const setup = await createOfferExperiment();
log(`experiment ${setup.experiment_id} started on flag ${setup.flag}`);

const port = await freePort();
const url = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, [join(ROOT, 'src', 'server.ts')], {
  cwd: ROOT,
  env: { ...process.env, OFFER_FLAG: setup.flag, PORT: String(port) },
  // The service's own output goes to stderr, so stdout stays ours.
  stdio: ['ignore', 2, 2],
});
const exited = once(server, 'exit');

let ledger;
try {
  await waitForHealth(url, server);
  log(`service is up on ${url}; sending ${config.users} shoppers`);
  ledger = await sendShoppers({ url, flag: setup.flag, ...config });
} finally {
  // SIGTERM makes the service flush its buffered events before it exits.
  if (server.exitCode === null) server.kill('SIGTERM');
}
const [exitCode, signal] = await exited;
log(`service exited (code ${exitCode}${signal ? `, signal ${signal}` : ''})`);

const ledgerPath = values.out ?? join(ROOT, 'runs', `${setup.flag}-seed${config.seed}.json`);
writeJson(ledgerPath, ledger);
const summary = {
  ...setup,
  ledger: ledgerPath,
  service: { url, exit_code: exitCode, signal },
  traffic: { config: ledger.config, elapsed_ms: ledger.elapsed_ms, totals: ledger.totals },
};
writeJson(join(ROOT, 'runs', `${setup.flag}-run.json`), summary);

console.log(JSON.stringify(summary, null, 2));
if (exitCode !== 0 || ledger.totals.errors > 0) {
  log(`run is not clean: service exit code ${exitCode}, ${ledger.totals.errors} shopper errors`);
  process.exitCode = 1;
}
console.log(String(setup.experiment_id));
