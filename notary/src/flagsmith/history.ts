// An experiment's rollout history, read from Flagsmith's audit log.
//
// Notary needs the highest rollout an experiment has had: someone enrolled at
// 100% is still a legitimate participant after the rollout is lowered to 50%.
//
// On a self-hosted open-source instance the audit API returned no entries for
// either an organisation API key or an admin user, while the rows exist in
// Postgres, so this reads the table directly. The percentage is only recorded
// inside the log sentence, so it is parsed from the text.

import pg from 'pg';

export interface RolloutChange {
  at: Date;
  percentage: number;
}

const ROLLOUT_LOG = /rollout set to (\d+(?:\.\d+)?)%/;

/** The percentage in a log line like "Experiment 'x' rollout set to 50.0% of all identities", or null. */
export function parseRolloutLog(log: string): number | null {
  const match = ROLLOUT_LOG.exec(log);
  if (!match) return null;
  const percentage = Number(match[1]);
  return percentage >= 0 && percentage <= 100 ? percentage : null;
}

/**
 * The highest rollout in effect at any point since `since`. That is the largest
 * value set after `since`, or the last value set before it, whichever is higher.
 * Falls back to `current` when the history says nothing.
 */
export function maxRolloutSince(history: RolloutChange[], since: Date | null, current: number): number {
  if (history.length === 0) return current;
  const sorted = [...history].sort((a, b) => a.at.getTime() - b.at.getTime());
  let inEffectAtStart: number | null = null;
  let max = current;
  for (const change of sorted) {
    if (since && change.at.getTime() <= since.getTime()) inEffectAtStart = change.percentage;
    else max = Math.max(max, change.percentage);
  }
  return inEffectAtStart === null ? max : Math.max(max, inEffectAtStart);
}

/**
 * Flag changes take a moment to reach applications: a server-side SDK refreshes
 * its copy of the environment every 60 seconds by default. An exposure shortly
 * after a rollout change may still reflect the rollout before it.
 */
export const ROLLOUT_GRACE_MS = 60_000;

/**
 * The rollout an identity exposed at `at` can legitimately have been enrolled
 * under: the highest value in effect at any moment in the grace period that
 * ends at `at`. Falls back to `current` when the history does not reach back
 * that far.
 */
export function rolloutAt(
  history: RolloutChange[],
  at: Date,
  current: number,
  graceMs: number = ROLLOUT_GRACE_MS,
): number {
  const sorted = [...history].sort((a, b) => a.at.getTime() - b.at.getTime());
  const windowStart = at.getTime() - graceMs;
  let inEffectAtWindowStart: number | null = null;
  let highest: number | null = null;
  for (const change of sorted) {
    const time = change.at.getTime();
    if (time <= windowStart) inEffectAtWindowStart = change.percentage;
    else if (time <= at.getTime()) highest = Math.max(highest ?? 0, change.percentage);
  }
  if (inEffectAtWindowStart !== null) highest = Math.max(highest ?? 0, inEffectAtWindowStart);
  return highest ?? current;
}

export class PgRolloutHistory {
  private readonly pool: pg.Pool;

  constructor(databaseUrl: string) {
    this.pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  }

  async changes(experimentId: number): Promise<RolloutChange[]> {
    const { rows } = await this.pool.query<{ created_date: Date; log: string }>(
      `SELECT created_date, log FROM audit_auditlog
        WHERE related_object_type = 'EXPERIMENT' AND related_object_id = $1
        ORDER BY created_date, id`,
      [experimentId],
    );
    const changes: RolloutChange[] = [];
    for (const row of rows) {
      const percentage = parseRolloutLog(row.log);
      if (percentage !== null) changes.push({ at: row.created_date, percentage });
    }
    return changes;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
