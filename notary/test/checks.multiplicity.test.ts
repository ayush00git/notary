import { describe, expect, it } from 'vitest';
import { multiplicityCheck, standardErrorFromInterval } from '../src/checks/multiplicity.ts';
import { compareToControl } from '../src/stats/flagsmith.ts';
import type { ArmStats, MetricInfo, MetricResult } from '../src/types.ts';

const metric: MetricInfo = {
  experimentMetricId: 1,
  metricId: 7,
  name: 'purchase',
  event: 'purchase',
  aggregation: 'occurrence',
  direction: 'up',
  expectedDirection: 'increase',
  lowerIsBetter: false,
  isGuardrail: false,
};

/** A result built the way Flagsmith builds it: each arm compared with control. */
function result(conversions: Record<string, number>, n = 1000): MetricResult {
  const arms: Record<string, ArmStats> = {};
  for (const [key, x] of Object.entries(conversions)) arms[key] = { n, sum: x, sumSquares: x };
  const inference = Object.fromEntries(
    Object.keys(arms)
      .filter((key) => key !== 'control')
      .map((key) => [key, compareToControl(arms.control!, arms[key]!)]),
  );
  return { metricId: 7, arms, inference };
}

describe('standardErrorFromInterval', () => {
  it('recovers the standard error Flagsmith used', () => {
    expect(standardErrorFromInterval({ lift: 0.2, ciLow: 0.2 - 1.959963984540054 * 0.1, ciHigh: 0.2 + 1.959963984540054 * 0.1, chanceToWin: 0.9 })).toBeCloseTo(0.1, 15);
  });
});

describe('multiplicityCheck', () => {
  it('passes trivially with one treatment arm', () => {
    const check = multiplicityCheck(result({ control: 100, a: 128 }), metric);
    expect(check.status).toBe('pass');
    expect(check.evidence.treatmentArms).toBe(1);
  });

  it('is skipped when no arm has a result', () => {
    const check = multiplicityCheck({ metricId: 7, arms: {}, inference: { a: null } }, metric);
    expect(check.status).toBe('skipped');
  });

  it('with 2 arms: family-wise rate below the independent bound, Dunnett-like corrected bar', () => {
    const check = multiplicityCheck(result({ control: 100, a: 100, b: 100 }), metric);
    const rate = check.evidence.familyWiseFalseWinRate as number;
    expect(rate).toBeGreaterThan(0.075);
    expect(rate).toBeLessThan(check.evidence.independentBound as number); // 1 - 0.95^2 = 0.0975
    // Equal arms share control with correlation 1/2: Dunnett's one-sided bar is z = 1.916.
    expect(check.evidence.correctedThreshold as number).toBeCloseTo(0.9723, 2);
    expect(check.status).toBe('pass');
  });

  it('with 3 arms: an uncorrected winner stops winning', () => {
    const check = multiplicityCheck(result({ control: 100, a: 128, b: 100, c: 100 }), metric);
    expect((check.evidence.chanceToWin as Record<string, number>).a).toBeGreaterThan(0.95);
    // Dunnett's one-sided bar for 3 arms is z = 2.062, a chance to win of 98.0%.
    expect(check.evidence.correctedThreshold as number).toBeCloseTo(0.98, 2);
    expect(check.evidence.uncorrectedWinners).toEqual(['a']);
    expect(check.evidence.correctedWinners).toEqual([]);
    expect(check.status).toBe('warn');
    expect(check.summary).toContain('a wins only without the correction');
  });

  it('keeps a strong winner and ranks it most likely best', () => {
    const check = multiplicityCheck(result({ control: 100, a: 150, b: 128 }), metric);
    expect(check.evidence.correctedWinners).toEqual(['a']);
    expect(check.evidence.uncorrectedWinners).toEqual(['a', 'b']);
    const best = check.evidence.probabilityBest as Record<string, number>;
    expect(best.a).toBeGreaterThan(0.85);
    expect(best.a! + best.b! + best.control!).toBeCloseTo(1, 12);
  });

  it('flips "best" for lower-is-better metrics', () => {
    const lower = { ...metric, lowerIsBetter: true };
    const check = multiplicityCheck(result({ control: 100, a: 60, b: 140 }), lower);
    const best = check.evidence.probabilityBest as Record<string, number>;
    expect(best.a).toBeGreaterThan(0.99);
  });

  it('is deterministic for a seed', () => {
    const r = result({ control: 100, a: 115, b: 108 });
    expect(multiplicityCheck(r, metric, { seed: 9 }).evidence).toEqual(multiplicityCheck(r, metric, { seed: 9 }).evidence);
  });
});
