// Shared by the stats harness: Flagsmith admin calls, experiment creation,
// seeded randomness, and the synthetic Conduit users.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const API = (process.env.FLAGSMITH_API_URL ?? 'http://localhost:8000').replace(/\/+$/, '');
export const ARMS = ['control', 'write_prompt'];

export async function admin(method, path, body) {
  const res = await fetch(`${API}/api/v1${path}`, {
    method,
    headers: { Authorization: `Api-Key ${process.env.FLAGSMITH_ADMIN_API_KEY}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  if (!res.ok) throw new Error(`${method} ${path} -> HTTP ${res.status}: ${typeof json === 'string' ? json.slice(0, 300) : JSON.stringify(json)}`);
  return json;
}

// mulberry32, same generator as demo-offers.
export function seededRandom(seed) {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** New flag + 50/50 experiment on article_published, started. One flag per run. */
export async function createExperiment(tag) {
  const PROJECT_ID = process.env.FLAGSMITH_PROJECT_ID;
  const ENV_KEY = process.env.FLAGSMITH_ENV_KEY_DEVELOPMENT;
  const run = `${tag}_${Date.now().toString(36)}`;
  const flag = `first_post_prompt_${run}`;
  const feature = await admin('POST', `/projects/${PROJECT_ID}/features/`, {
    name: flag, type: 'MULTIVARIATE', initial_value: 'none', default_enabled: true,
  });
  const option = await admin('POST', `/projects/${PROJECT_ID}/features/${feature.id}/mv-options/`, {
    feature: feature.id, type: 'unicode', string_value: 'write_prompt', key: 'write_prompt', default_percentage_allocation: 0,
  });
  const metric = await admin('POST', `/environments/${ENV_KEY}/experiment-metrics/`, {
    name: `article_published_${run}`, aggregation: 'occurrence', direction: 'up',
    definition: { version: 1, event: 'article_published' },
  });
  const experiment = await admin('POST', `/environments/${ENV_KEY}/experiments/`, {
    feature: feature.id,
    name: flag,
    hypothesis: 'A "write your first article" card on the home page makes more new users publish.',
    metrics: [{ metric: metric.id, expected_direction: 'increase' }],
    experiment_rollout: {
      enabled: true,
      rollout_percentage: 100,
      feature_state_value: { type: 'string', value: 'none' },
      multivariate_feature_state_values: [{ multivariate_feature_option: option.id, percentage_allocation: 50 }],
    },
  });
  const started = await admin('POST', `/environments/${ENV_KEY}/experiments/${experiment.id}/start/`, {});
  return { run, flag, feature_id: feature.id, metric_id: metric.id, experiment_id: experiment.id, status: started.status };
}

async function call(base, method, path, body, token) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Token ${token}`;
  const res = await fetch(`${base}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: res.status, json, text };
}

/**
 * The synthetic user model (ground truth). Per user, two dice are drawn up front from the seed:
 *   roll    publishes iff roll < rates[arm served]
 *   roll2   a non-publisher comes back for a second visit iff roll2 < RETURN_RATE
 * Flow: sign up -> load home (GET /api/user; the arm served is read from the response)
 *       -> [return visit: log in -> load home] -> [publish an article].
 * Publishers always return (they log in to write). "Engaged" users, roll < max(rates) + ENGAGED_EXTRA
 * (every would-be publisher plus some who won't publish), load home straight after sign-up;
 * everyone else after THINK_MS. This only matters if
 * the app's behaviour depends on timing; correctly instrumented, it does not.
 */
export const RETURN_RATE = 0.3;
export const THINK_MS = 300;
export const ENGAGED_EXTRA = 0.15;

export async function sendUsers({ url, run, users, seed, concurrency, rates }) {
  const base = url.replace(/\/+$/, '');
  const random = seededRandom(seed);
  const dice = Array.from({ length: users }, () => [random(), random()]);
  const maxRate = Math.max(...Object.values(rates));
  const out = new Array(users);
  const startedAt = Date.now();

  async function one(i) {
    const [roll, roll2] = dice[i];
    const username = `cw_${run}_s${seed}_${i}`;
    const password = 'correct-horse-battery';
    const email = `${username}@example.test`;
    const signup = await call(base, 'POST', '/api/users', { user: { username, email, password } });
    if (signup.status !== 201) throw new Error(`signup -> ${signup.status} ${signup.text.slice(0, 200)}`);
    let token = signup.json.user.token;

    const engaged = roll < maxRate + ENGAGED_EXTRA;
    if (!engaged) await sleep(THINK_MS);
    const home = await call(base, 'GET', '/api/user', undefined, token);
    if (home.status !== 200) throw new Error(`home -> ${home.status}`);
    const served = home.json.onboarding?.firstPostPrompt ? 'write_prompt' : 'control';
    const publishes = roll < (rates[served] ?? 0);
    const returns = publishes || roll2 < RETURN_RATE;

    let servedOnReturn = null;
    if (returns) {
      const login = await call(base, 'POST', '/api/users/login', { user: { email, password } });
      if (login.status !== 200) throw new Error(`login -> ${login.status}`);
      token = login.json.user.token;
      const home2 = await call(base, 'GET', '/api/user', undefined, token);
      if (home2.status !== 200) throw new Error(`home2 -> ${home2.status}`);
      servedOnReturn = home2.json.onboarding?.firstPostPrompt ? 'write_prompt' : 'control';
    }
    if (publishes) {
      const article = { title: `First post by ${username}`, description: 'Hello', body: 'My first article.', tagList: ['intro'] };
      const res = await call(base, 'POST', '/api/articles', { article }, token);
      if (res.status !== 201) throw new Error(`publish -> ${res.status} ${res.text.slice(0, 1200)}`);
    }
    return { username, served, servedOnReturn, engaged, returns, publishes };
  }

  let next = 0;
  async function worker() {
    while (next < users) {
      const i = next++;
      try { out[i] = await one(i); } catch (e) { out[i] = { username: `cw_${run}_s${seed}_${i}`, error: String(e.message ?? e) }; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, users) }, worker));

  const byArm = {};
  let errors = 0;
  for (const u of out) {
    if (u.error) { errors++; continue; }
    const a = (byArm[u.served] ??= { users: 0, published: 0, returned: 0 });
    a.users++; if (u.publishes) a.published++; if (u.returns) a.returned++;
  }
  return { config: { users, seed, concurrency, rates, RETURN_RATE, THINK_MS, ENGAGED_EXTRA }, elapsed_ms: Date.now() - startedAt, totals: { errors, by_arm: byArm }, users: out };
}
