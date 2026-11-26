// Reads Notary's settings from the environment. Nothing is read from disk here,
// so secrets stay wherever the user keeps them (for local work: infra/flagsmith.env).

export interface NotaryConfig {
  /** Flagsmith base URL, e.g. http://localhost:8000 */
  apiUrl: string;
  /** Organisation API key for the Management API. */
  adminKey: string;
  /** Client-side environment key of the environment being audited. */
  environmentKey: string;
  /** Server-side key ("ser....") for local evaluation. */
  serverKey: string;
  /** Postgres holding Flagsmith's experiment events. */
  databaseUrl: string;
}

const DEFAULT_API_URL = 'http://localhost:8000';
// Matches infra/docker-compose.yml: local-only port, the Compose file's default password.
const DEFAULT_DATABASE_URL = 'postgresql://postgres:password@127.0.0.1:54320/flagsmith';

type Env = Record<string, string | undefined>;

function firstSet(env: Env, names: string[]): string | undefined {
  for (const name of names) {
    const value = env[name];
    if (value) return value;
  }
  return undefined;
}

export function loadConfig(env: Env = process.env): NotaryConfig {
  const required = {
    adminKey: ['FLAGSMITH_ADMIN_API_KEY'],
    environmentKey: ['FLAGSMITH_ENVIRONMENT_KEY', 'FLAGSMITH_ENV_KEY_DEVELOPMENT'],
    serverKey: ['FLAGSMITH_SERVER_KEY', 'FLAGSMITH_SERVER_KEY_DEVELOPMENT'],
  };

  const missing: string[] = [];
  const values: Record<string, string> = {};
  for (const [field, names] of Object.entries(required)) {
    const value = firstSet(env, names);
    if (value) values[field] = value;
    else missing.push(names[0]!);
  }
  if (missing.length > 0) {
    throw new Error(
      `Missing environment variables: ${missing.join(', ')}. For the local instance run: source infra/flagsmith.env`,
    );
  }

  return {
    apiUrl: (env.FLAGSMITH_API_URL ?? DEFAULT_API_URL).replace(/\/+$/, ''),
    adminKey: values.adminKey!,
    environmentKey: values.environmentKey!,
    serverKey: values.serverKey!,
    databaseUrl: env.NOTARY_DATABASE_URL ?? DEFAULT_DATABASE_URL,
  };
}
