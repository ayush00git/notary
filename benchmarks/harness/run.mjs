// One experiment end to end against Conduit:
//   new flag + experiment -> start Conduit (built copy in --app) -> synthetic users
//   -> SIGTERM (Conduit flushes its Flagsmith events) -> notary audit --out <report>
//
//   set -a; source infra/flagsmith.env; set +a
//   node stats/run.mjs --app conduit --tag A --seed 1 --rates control=0.1,write_prompt=0.1
//
// Writes stats/runs/<tag>-seed<seed>.{ledger,report,row}.json and prints the row.

import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { createExperiment, sendUsers, sleep, writeJson } from './lib.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO = resolve(HERE, '..');
const NEW_NOTARY = process.env.NEW_NOTARY_DIR; // notary/ of the improved version
const OLD_NOTARY = process.env.OLD_NOTARY_DIR; // notary/ of origin/main
if (!NEW_NOTARY || !OLD_NOTARY) throw new Error('set NEW_NOTARY_DIR and OLD_NOTARY_DIR');
const log = (m) => console.error(`[run] ${m}`);

const { values } = parseArgs({
  options: {
    app: { type: 'string', default: join(REPO, 'conduit') },
    tag: { type: 'string', default: 'A' },
    seed: { type: 'string', default: '1' },
    users: { type: 'string', default: '600' },
    concurrency: { type: 'string', default: '12' },
    rates: { type: 'string', default: 'control=0.1,write_prompt=0.1' },
    'out-dir': { type: 'string', default: join(HERE, 'runs') },
  },
});
const rates = Object.fromEntries(values.rates.split(',').map((p) => { const [k, v] = p.split('='); return [k, Number(v)]; }));
const seed = Number(values.seed);
const users = Number(values.users);

async function freePort() {
  const s = createServer(); s.listen(0, '127.0.0.1'); await once(s, 'listening');
  const { port } = s.address(); s.close(); await once(s, 'close'); return port;
}

const setup = await createExperiment(`${values.tag.toLowerCase()}s${seed}`);
log(`experiment ${setup.experiment_id} on ${setup.flag}`);

const port = await freePort();
const url = `http://127.0.0.1:${port}`;
const app = resolve(values.app);
const server = spawn(process.execPath, [join(app, 'dist/api/main.js')], {
  cwd: app,
  env: {
    ...process.env,
    PORT: String(port),
    JWT_SECRET: 'stats-run',
    DATABASE_URL: process.env.CONDUIT_DATABASE_URL ?? 'postgresql://postgres:password@127.0.0.1:54330/conduit',
    FLAGSMITH_ENVIRONMENT_KEY: process.env.FLAGSMITH_ENV_KEY_DEVELOPMENT,
    FIRST_POST_FLAG: setup.flag,
  },
  stdio: ['ignore', 2, 2],
});
const exited = once(server, 'exit');
for (let i = 0; ; i++) {
  if (server.exitCode !== null) throw new Error('Conduit exited before it was ready');
  try { if ((await fetch(url)).ok) break; } catch { /* not yet */ }
  if (i > 100) throw new Error('Conduit not ready after 10s');
  await sleep(100);
}

let ledger;
try {
  ledger = await sendUsers({ url, run: setup.run, users, seed, concurrency: Number(values.concurrency), rates });
} finally {
  if (server.exitCode === null) server.kill('SIGTERM');
}
const [exitCode] = await exited;
log(`conduit exited ${exitCode}; ${ledger.totals.errors} user errors; ${JSON.stringify(ledger.totals.by_arm)}`);

const base = join(values['out-dir'], `${values.tag}-seed${seed}`);
writeJson(`${base}.ledger.json`, { setup, ...ledger });

await sleep(2000); // let the events API commit the last batch
// New Notary first, with a results refresh; then the old Notary on the same results snapshot.
const audits = {};
for (const [version, dir, extra] of [['new', NEW_NOTARY, []], ['old', OLD_NOTARY, ['--no-refresh']]]) {
  const reportPath = `${base}.${version}.report.json`;
  const audit = spawnSync(process.execPath, ['src/cli.ts', 'audit', String(setup.experiment_id), '--out', reportPath, ...extra], {
    cwd: dir, encoding: 'utf8', env: process.env,
  });
  writeJson(`${base}.${version}.audit-stdout.json`, { exit: audit.status, stdout: audit.stdout, stderr: audit.stderr });
  if (audit.status === null || audit.status > 2) {
    log(`${version} audit failed: exit ${audit.status}\n${audit.stderr}`);
    process.exit(1);
  }
  audits[version] = { exit: audit.status, report: JSON.parse(readFileSync(reportPath, 'utf8')) };
}
const row = {
  tag: values.tag, seed, experiment_id: setup.experiment_id, flag: setup.flag, rates,
  truth_by_arm: ledger.totals.by_arm, user_errors: ledger.totals.errors, conduit_exit: exitCode,
};
writeJson(`${base}.row.json`, row);
console.log(JSON.stringify({ tag: row.tag, seed, experiment_id: row.experiment_id,
  new: audits.new.report.verdict.decision, old: audits.old.report.verdict.decision }));
