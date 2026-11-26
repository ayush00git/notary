import { describe, expect, it } from 'vitest';
import { falseWinCheck, simulateFalseWinRate } from '../src/checks/falsewin.ts';

const design = { treatmentArms: 1, identitiesPerArm: 1000, baseRate: 0.1, looks: 1 };

describe('simulateFalseWinRate', () => {
  it('is near the nominal 5% for one arm read once', () => {
    // Below 5% at this size: Flagsmith's delta-method error is larger when the
    // treatment mean is higher, so positive false wins are rarer (see the next test).
    const rate = simulateFalseWinRate(design);
    expect(rate).toBeGreaterThan(0.02);
    expect(rate).toBeLessThan(0.06);
  });

  it('approaches 5% as samples grow, from below for higher-is-better and above for lower-is-better', () => {
    const big = { ...design, identitiesPerArm: 20_000 };
    const up = simulateFalseWinRate(big, { simulations: 3000 });
    expect(up).toBeGreaterThan(0.035);
    expect(up).toBeLessThan(0.06);
    expect(simulateFalseWinRate({ ...design, lowerIsBetter: true })).toBeGreaterThan(simulateFalseWinRate(design) + 0.02);
  });

  it('is clearly higher when results are read many times', () => {
    expect(simulateFalseWinRate({ ...design, looks: 10 })).toBeGreaterThan(2 * simulateFalseWinRate(design));
  });

  it('is clearly higher with several arms', () => {
    expect(simulateFalseWinRate({ ...design, treatmentArms: 3 })).toBeGreaterThan(2 * simulateFalseWinRate(design));
  });

  it('is identical for the same seed and differs for another', () => {
    const many = { ...design, treatmentArms: 2, looks: 5 };
    expect(simulateFalseWinRate(many, { seed: 11 })).toBe(simulateFalseWinRate(many, { seed: 11 }));
    expect(simulateFalseWinRate(many, { seed: 11 })).not.toBe(simulateFalseWinRate(many, { seed: 12 }));
  });

  it('runs a default 3-arm, 10-look simulation well under 2 seconds', () => {
    const start = performance.now();
    simulateFalseWinRate({ ...design, treatmentArms: 3, looks: 10 });
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe('falseWinCheck', () => {
  it('passes for a single read of one arm', () => {
    const check = falseWinCheck(design);
    expect(check.status).toBe('pass');
    expect(check.summary).toMatch(/shows a winner about \d+\.\d% of the time, against a nominal 5\.0%/);
  });

  it('warns and says so plainly for many reads of several arms', () => {
    const check = falseWinCheck({ ...design, treatmentArms: 3, looks: 10 });
    expect(check.status).toBe('warn');
    expect(check.summary).toContain('3 treatment arms, results read 10 times');
    expect(check.evidence.falseWinRate as number).toBeGreaterThan(0.12);
  });
});
