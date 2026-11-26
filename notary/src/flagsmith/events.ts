// Reads raw experiment events from Flagsmith's own Postgres.
//
// Flagsmith's API returns totals per variant. Notary needs the rows behind
// them (who reported which variant, and when), and on a self-hosted instance
// using the Flagsmith database as its warehouse those rows live in one table.

import pg from 'pg';
import type { ConversionEvent, EventStore, ExposureEvent, TimeWindow } from '../types.ts';

const EVENTS_TABLE = 'experimentation_sdkexperimentationevent';
/** The event name the SDKs send when an identity is served a variant. */
export const EXPOSURE_EVENT = '$flag_exposure';

/** Stored as JSON text; anything that is not a JSON object is treated as no traits. */
export function parseTraits(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Event values are stored as text; a non-numeric value counts as no value. */
export function parseNumericValue(raw: string | null): number | null {
  if (raw === null || raw.trim() === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/**
 * Builds the time filter. Like Flagsmith's own queries the window is half-open:
 * `from` is included and `to` is excluded, on the event's own timestamp.
 */
function windowClause(window: TimeWindow, params: unknown[]): string {
  let clause = '';
  if (window.from) {
    params.push(window.from);
    clause += ` AND timestamp >= $${params.length}`;
  }
  if (window.to) {
    params.push(window.to);
    clause += ` AND timestamp < $${params.length}`;
  }
  return clause;
}

// The identifier column is nullable, but an event without one cannot be tied
// to an identity, so both queries leave such rows out.
export class PgEventStore implements EventStore {
  private readonly pool: pg.Pool;

  constructor(databaseUrl: string) {
    this.pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  }

  async exposures(query: { environmentKey: string; featureName: string } & TimeWindow): Promise<ExposureEvent[]> {
    const params: unknown[] = [query.environmentKey, EXPOSURE_EVENT, query.featureName];
    const sql =
      `SELECT identifier, value, timestamp, traits FROM ${EVENTS_TABLE}` +
      ` WHERE environment_key = $1 AND event = $2 AND feature_name = $3 AND identifier IS NOT NULL` +
      windowClause(query, params) +
      ` ORDER BY timestamp, id`;
    const { rows } = await this.pool.query<{ identifier: string; value: string | null; timestamp: Date; traits: string | null }>(
      sql,
      params,
    );
    return rows.map((row) => ({
      identifier: row.identifier,
      variant: row.value,
      timestamp: row.timestamp,
      traits: parseTraits(row.traits),
    }));
  }

  async conversions(query: { environmentKey: string; events: string[] } & TimeWindow): Promise<ConversionEvent[]> {
    if (query.events.length === 0) return [];
    const params: unknown[] = [query.environmentKey, query.events];
    const sql =
      `SELECT identifier, event, value, timestamp FROM ${EVENTS_TABLE}` +
      ` WHERE environment_key = $1 AND event = ANY($2) AND identifier IS NOT NULL` +
      windowClause(query, params) +
      ` ORDER BY timestamp, id`;
    const { rows } = await this.pool.query<{ identifier: string; event: string; value: string | null; timestamp: Date }>(
      sql,
      params,
    );
    return rows.map((row) => ({
      identifier: row.identifier,
      event: row.event,
      value: parseNumericValue(row.value),
      timestamp: row.timestamp,
    }));
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
