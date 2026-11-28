import { describe, expect, it } from 'vitest';
import { FRAGILE_AT, fragilityCheck, fragilityIndex } from '../src/checks/fragility.ts';
import { inferTreatment } from '../src/stats/flagsmith.ts';
import type { MetricResult } from '../src/types.ts';

const up = { aggregation: 'occurrence' as const, lowerIsBetter: false, name: 'purchase' };
const arm = (n: number, sum: number) => ({ n, sum, sumSquares: sum });

function result(control: [number, number], treatment: [number, number]): MetricResult {
  const c = arm(...control);
  const t = arm(...treatment);
  return { metricId: 1, arms: { control: c, buy_now: t }, inference: { buy_now: inferTreatment(up, c, t) } };
}

describe('fragilityIndex', () => {
  it('counts the converters a win rests on', () => {
    // Experiment 20 of the Conduit benchmark: 18/303 vs 33/297, 95.1% chance to win.
    const k = fragilityIndex(up, arm(303, 18), arm(297, 33));
    expect(k).toBe(1);
    // After removing k converters the chance to win is at or under 95%, and not before.
    expect(inferTreatment(up, arm(303, 18), arm(297, 33 - k!))!.chanceToWin).toBeLessThanOrEqual(0.95);
  });

  it('is large for a clear win', () => {
    expect(fragilityIndex(up, arm(500, 50), arm(500, 100))!).toBeGreaterThan(20);
  });

  it('moves non-converters the other way for a lower-is-better metric', () => {
    const down = { aggregation: 'occurrence' as const, lowerIsBetter: true };
    expect(fragilityIndex(down, arm(500, 100), arm(500, 50))!).toBeGreaterThan(20);
  });

  it('does not apply to metrics that are not yes/no', () => {
    expect(fragilityIndex({ aggregation: 'count', lowerIsBetter: false }, arm(300, 30), arm(300, 60))).toBeNull();
  });
});

describe('fragilityCheck', () => {
  it('warns on a win that a few outcomes would undo', () => {
    const check = fragilityCheck(up, result([303, 18], [297, 33]), ['buy_now']);
    expect(check.status).toBe('warn');
    expect(check.evidence.fragileAt).toBe(FRAGILE_AT);
  });

  it('passes a clear win', () => {
    expect(fragilityCheck(up, result([500, 50], [500, 100]), ['buy_now']).status).toBe('pass');
  });

  it('is skipped without a winner', () => {
    expect(fragilityCheck(up, result([300, 30], [300, 31]), []).status).toBe('skipped');
  });
});
