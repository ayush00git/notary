import { describe, expect, it } from 'vitest';
import {
  armStatsFromValues,
  compareToControl,
  inferTreatment,
  normalCdf,
} from '../src/stats/flagsmith.ts';

// Golden values: returned by a real Flagsmith 2.295.2 instance for a run where
// control had 35 conversions in 301 identities and the variant 65 in 299.
const control = { n: 301, sum: 35, sumSquares: 35 };
const variant = { n: 299, sum: 65, sumSquares: 65 };
const golden = {
  lift: 0.8695652173913043,
  ciLow: 0.1607957045378654,
  ciHigh: 1.5783347302447432,
  chanceToWin: 0.9919052037892584,
};

describe('normalCdf', () => {
  it('matches known values', () => {
    expect(normalCdf(0)).toBeCloseTo(0.5, 15);
    expect(normalCdf(1.959963984540054)).toBeCloseTo(0.975, 12);
    expect(normalCdf(-1.959963984540054)).toBeCloseTo(0.025, 12);
    expect(normalCdf(1)).toBeCloseTo(0.8413447460685429, 12);
    expect(normalCdf(-3)).toBeCloseTo(0.0013498980316300946, 12);
  });

  it('is monotonic and bounded across the switch to the tail formula', () => {
    let previous = 0;
    for (let z = -9; z <= 9; z += 0.25) {
      const p = normalCdf(z);
      expect(p).toBeGreaterThanOrEqual(previous);
      expect(p).toBeGreaterThanOrEqual(0);
      expect(p).toBeLessThanOrEqual(1);
      previous = p;
    }
  });
});

describe('compareToControl', () => {
  it('reproduces a live Flagsmith result to 12 decimal places', () => {
    const inference = compareToControl(control, variant);
    expect(inference).not.toBeNull();
    expect(inference!.lift).toBeCloseTo(golden.lift, 12);
    expect(inference!.ciLow).toBeCloseTo(golden.ciLow, 12);
    expect(inference!.ciHigh).toBeCloseTo(golden.ciHigh, 12);
    expect(inference!.chanceToWin).toBeCloseTo(golden.chanceToWin, 12);
  });

  it('returns null when control has no conversions', () => {
    expect(compareToControl({ n: 300, sum: 0, sumSquares: 0 }, variant)).toBeNull();
  });

  it('returns null with fewer than two identities in an arm', () => {
    expect(compareToControl({ n: 1, sum: 1, sumSquares: 1 }, variant)).toBeNull();
  });

  it('is certain when there is no spread', () => {
    const flat = { n: 100, sum: 100, sumSquares: 100 };
    expect(compareToControl(flat, flat)).toEqual({ lift: 0, ciLow: 0, ciHigh: 0, chanceToWin: 0.5 });
  });
});

describe('inferTreatment', () => {
  const occurrence = { aggregation: 'occurrence' as const, lowerIsBetter: false };

  it('withholds inference below 50 identities in an arm', () => {
    expect(inferTreatment(occurrence, { n: 49, sum: 10, sumSquares: 10 }, variant)).toBeNull();
  });

  it('withholds inference below 5 conversions for occurrence metrics', () => {
    expect(inferTreatment(occurrence, { n: 300, sum: 4, sumSquares: 4 }, variant)).toBeNull();
  });

  it('flips chance to win for lower-is-better metrics', () => {
    const flipped = inferTreatment({ aggregation: 'occurrence', lowerIsBetter: true }, control, variant);
    expect(flipped!.chanceToWin).toBeCloseTo(1 - golden.chanceToWin, 12);
    expect(flipped!.lift).toBeCloseTo(golden.lift, 12);
  });
});

describe('armStatsFromValues', () => {
  it('builds the three running totals', () => {
    expect(armStatsFromValues([0, 1, 1, 0, 1])).toEqual({ n: 5, sum: 3, sumSquares: 3 });
    expect(armStatsFromValues([2, 3])).toEqual({ n: 2, sum: 5, sumSquares: 13 });
  });
});
