// Small helpers shared by the scripts: credentials, admin API calls, seeded randomness.

export const API = process.env.FLAGSMITH_API_URL ?? 'http://localhost:8000';

export function requireEnv() {
  const env = {
    ADMIN_KEY: process.env.FLAGSMITH_ADMIN_API_KEY,
    PROJECT_ID: process.env.FLAGSMITH_PROJECT_ID,
    ENV_KEY: process.env.FLAGSMITH_ENV_KEY_DEVELOPMENT,
    SERVER_KEY: process.env.FLAGSMITH_SERVER_KEY_DEVELOPMENT,
  };
  if (!env.ADMIN_KEY || !env.PROJECT_ID || !env.ENV_KEY) {
    console.error('Missing credentials. Run: source ../infra/flagsmith.env');
    process.exit(1);
  }
  return env;
}

// Calls the Flagsmith admin API with the organisation API key.
export async function admin(method, path, body) {
  const res = await fetch(`${API}/api/v1${path}`, {
    method,
    headers: {
      Authorization: `Api-Key ${process.env.FLAGSMITH_ADMIN_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  if (!res.ok) {
    const detail = typeof json === 'string' ? json.slice(0, 400) : JSON.stringify(json);
    throw new Error(`${method} ${path} -> HTTP ${res.status}: ${detail}`);
  }
  return json;
}

// Deterministic random numbers in [0, 1) from a 32-bit seed (mulberry32).
export function seededRandom(seed) {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
