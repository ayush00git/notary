// Phase 2 probe: can a user's experiment variant be recomputed outside the app?
//
// Reads stored exposure rows (identifier <TAB> reported variant) on stdin, then
// recomputes each identity's variant two independent ways and compares:
//   local  - Flagsmith's evaluation engine running in this process, from the
//            environment document (no per-user request to the server)
//   remote - the server's own identity evaluation
//
// Usage:
//   source ../infra/flagsmith.env
//   <exposure rows> | SERVER_KEY=ser.xxx node phase2.mjs <flag> [forge-count]
//
// With forge-count > 0 it first sends that many exposures reporting the WRONG
// variant for brand-new identities (using only the public client key), to check
// that the comparison catches them.

import { Flagsmith } from '@flagsmith/nodejs';
import { readFileSync } from 'node:fs';

const API = process.env.FLAGSMITH_API_URL ?? 'http://localhost:8000';
const ENV_KEY = process.env.FLAGSMITH_ENV_KEY_DEVELOPMENT;
const SERVER_KEY = process.env.SERVER_KEY;
const EVENTS_URL = process.env.FLAGSMITH_EVENTS_URL ?? `${API}/api/`;
const FLAG = process.argv[2];
const FORGE = Number(process.argv[3] ?? 0);

if (!ENV_KEY || !SERVER_KEY || !FLAG) {
  console.error('Need FLAGSMITH_ENV_KEY_DEVELOPMENT, SERVER_KEY and a flag name.');
  process.exit(1);
}

const variantOf = (flag) => flag.variant ?? String(flag.value);

const local = new Flagsmith({
  environmentKey: SERVER_KEY, apiUrl: `${API}/api/v1/`, enableLocalEvaluation: true,
});
const remote = new Flagsmith({ environmentKey: ENV_KEY, apiUrl: `${API}/api/v1/` });

async function main() {
  const reported = new Map(); // identifier -> Set of reported variants
  for (const line of readFileSync(0, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const [identifier, value] = line.split('\t');
    if (!reported.has(identifier)) reported.set(identifier, new Set());
    reported.get(identifier).add(value);
  }

  const forged = [];
  if (FORGE > 0) {
    const forger = new Flagsmith({
      environmentKey: ENV_KEY, apiUrl: `${API}/api/v1/`,
      enableEvents: true, eventProcessorConfig: { eventsApiUrl: EVENTS_URL },
    });
    for (let i = 0; i < FORGE; i++) {
      const id = `forged_${Date.now().toString(36)}_${i}`;
      const truth = variantOf((await local.getIdentityFlags(id)).getFlag(FLAG));
      const lie = truth === 'control' ? 'buy_now' : 'control';
      forger.trackExposureEvent(FLAG, { identifier: id, value: lie });
      forged.push(id);
      reported.set(id, new Set([lie]));
    }
    await forger.close();
  }

  const t0 = performance.now();
  let localMs = 0, remoteMs = 0;
  const out = { identities: reported.size, forged_sent: forged.length,
    local_vs_reported: { match: 0, mismatch: 0 }, remote_vs_reported: { match: 0, mismatch: 0 },
    local_vs_remote: { match: 0, mismatch: 0 }, multi_value_identities: 0,
    mismatched_ids_sample: [], forged_caught: 0 };

  for (const [id, values] of reported) {
    if (values.size > 1) { out.multi_value_identities++; continue; }
    const rep = [...values][0];
    let s = performance.now();
    const l = variantOf((await local.getIdentityFlags(id)).getFlag(FLAG));
    localMs += performance.now() - s;
    s = performance.now();
    const r = variantOf((await remote.getIdentityFlags(id)).getFlag(FLAG));
    remoteMs += performance.now() - s;

    out.local_vs_remote[l === r ? 'match' : 'mismatch']++;
    out.remote_vs_reported[r === rep ? 'match' : 'mismatch']++;
    if (l === rep) out.local_vs_reported.match++;
    else {
      out.local_vs_reported.mismatch++;
      if (forged.includes(id)) out.forged_caught++;
      if (out.mismatched_ids_sample.length < 3) out.mismatched_ids_sample.push({ id, reported: rep, recomputed: l });
    }
  }
  out.ms_per_identity = { local: +(localMs / reported.size).toFixed(3), remote: +(remoteMs / reported.size).toFixed(2) };
  out.total_ms = Math.round(performance.now() - t0);
  console.log(JSON.stringify(out, null, 2));
  await local.close?.();
  await remote.close?.();
}

main().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
