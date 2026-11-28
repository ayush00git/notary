// Settings for the offers service, read once from the environment at start-up.

export interface Config {
  port: number;
  /** Name of the Flagsmith flag that decides the checkout offer. */
  flagName: string;
  /** Flagsmith base URL, e.g. http://localhost:8000 */
  apiUrl: string;
  environmentKey: string;
}

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env = process.env): Config {
  const flagName = env.OFFER_FLAG;
  const environmentKey = env.FLAGSMITH_ENVIRONMENT_KEY ?? env.FLAGSMITH_ENV_KEY_DEVELOPMENT;
  const missing: string[] = [];
  if (!flagName) missing.push('OFFER_FLAG');
  if (!environmentKey) missing.push('FLAGSMITH_ENVIRONMENT_KEY');
  if (!flagName || !environmentKey) {
    throw new Error(`Missing environment variables: ${missing.join(', ')}`);
  }

  const port = Number(env.PORT ?? 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`PORT must be a port number, got "${env.PORT}"`);
  }

  return {
    port,
    flagName,
    apiUrl: (env.FLAGSMITH_API_URL ?? 'http://localhost:8000').replace(/\/+$/, ''),
    environmentKey,
  };
}
