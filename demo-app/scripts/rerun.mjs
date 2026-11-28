// Runs one fresh experiment through the copy of the store this script sits in,
// and prints the new experiment's id as the last line of standard output.
//
//   source ../infra/flagsmith.env && node scripts/rerun.mjs
//
// Notary uses it to try out a proposed fix: it runs this from a patched copy of
// the store (`notary diagnose ... --rerun "node scripts/rerun.mjs"`) and then
// audits the experiment it reports. The copy is served on a spare port, so a
// store already running on 5173 is left alone.
//
// The planted truth is the default one: both buttons convert the same.
// Environment: SHOPPERS (default 600), SEED (default 7).

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { requireEnv } from './lib.mjs';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { ENV_KEY } = requireEnv();
const shoppers = process.env.SHOPPERS ?? '600';
const seed = process.env.SEED ?? '7';
// Ledgers are kept with the real store's runs, not in a temporary copy.
const runs = path.join(process.env.NOTARY_ORIGINAL_DIR ?? app, 'runs');
const log = (text) => process.stderr.write(`${text}\n`);

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

// Runs one of the store's scripts and returns what it printed. Its progress goes to stderr.
function script(name, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(app, 'scripts', name), ...args], {
      cwd: app,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(stdout) : reject(new Error(`${name} exited with code ${code}`))));
  });
}

// A copy of the store has no .env.local; the key it needs is the one the scripts already use.
process.env.VITE_FLAGSMITH_ENV_KEY ??= ENV_KEY;
const port = await freePort();
const cacheDir = mkdtempSync(path.join(tmpdir(), 'store-rerun-'));
const server = await createServer({
  root: app,
  cacheDir, // its own cache, so it cannot disturb a store that is already running
  logLevel: 'warn',
  // Dependencies may be linked in from the real store's folder, outside this copy.
  server: { port, strictPort: true, host: '127.0.0.1', fs: { strict: false } },
});

let experimentId;
try {
  await server.listen();
  const url = `http://127.0.0.1:${port}`;
  const setup = JSON.parse(await script('setup.mjs', []));
  experimentId = setup.experiment_id;
  log(`Experiment ${experimentId} on flag ${setup.flag}. Sending ${shoppers} shoppers through ${app} (about ${Math.ceil(Number(shoppers) / 200)} minutes)...`);
  mkdirSync(runs, { recursive: true });
  const traffic = await script('traffic.mjs', [
    '--flag', setup.flag, '--url', url, '--users', shoppers, '--seed', seed,
    '--out', path.join(runs, `rerun-${setup.flag}.json`),
  ]);
  log(JSON.stringify(JSON.parse(traffic).totals));
} finally {
  await server.close();
  rmSync(cacheDir, { recursive: true, force: true });
}

console.log(experimentId);
