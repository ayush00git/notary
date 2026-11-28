// Runs an audit against the configured Flagsmith instance: its admin API, its
// event tables and the SDK's own evaluation engine. Shared by the command line
// and the MCP server, so both audit in exactly the same way.

import { loadConfig } from '../config.ts';
import type { FlagsmithAdmin } from '../flagsmith/admin.ts';
import { EngineResolver } from '../flagsmith/engine.ts';
import { PgEventStore } from '../flagsmith/events.ts';
import { PgRolloutHistory } from '../flagsmith/history.ts';
import { runAudit } from './run.ts';
import type { AuditReport } from './run.ts';

export interface LiveAuditOptions {
  experimentId: number;
  /** How many times the results have been read with a view to stopping. */
  looks: number;
  /** Ask Flagsmith to recompute its results first (allowed once per 5 minutes per experiment). */
  refresh: boolean;
}

/** Runs one audit and closes its database connections afterwards. */
export async function auditExperiment(admin: FlagsmithAdmin, options: LiveAuditOptions): Promise<AuditReport> {
  const config = loadConfig();
  const store = new PgEventStore(config.databaseUrl);
  const history = new PgRolloutHistory(config.databaseUrl);
  try {
    return await runAudit(
      {
        admin,
        store,
        rolloutChanges: (id) => history.changes(id),
        resolverFor: (experiment, rolloutPercentage) =>
          new EngineResolver({
            apiUrl: config.apiUrl,
            serverKey: config.serverKey,
            featureName: experiment.featureName,
            experimentId: experiment.id,
            rolloutPercentage,
          }),
      },
      { environmentKey: config.environmentKey, ...options },
    );
  } finally {
    await store.close();
    await history.close();
  }
}
