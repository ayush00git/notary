import { describe, expect, it } from 'vitest';
import { chiSquareSurvival, logGamma, regularizedGammaQ, srmCheck } from '../src/checks/srm.ts';

describe('logGamma', () => {
  it('matches known values', () => {
    expect(logGamma(1)).toBeCloseTo(0, 13);
    expect(logGamma(0.5)).toBeCloseTo(Math.log(Math.sqrt(Math.PI)), 13);
    expect(logGamma(10)).toBeCloseTo(Math.log(362880), 12);
    expect(logGamma(0.1)).toBeCloseTo(2.252712651734206, 12);
  });
});

describe('chiSquareSurvival', () => {
  // Critical values from standard chi-square tables (scipy.stats.chi2.isf).
  it.each([
    [3.841458820694124, 1, 0.05],
    [10.827566170662733, 1, 0.001],
    [5.991464547107979, 2, 0.05],
    [16.26623619623813, 3, 0.001],
    [11.070497693516351, 5, 0.05],
    [124.34211340400407, 100, 0.05],
  ])('P(X >= %f | df=%i) = %f', (statistic, df, p) => {
    expect(chiSquareSurvival(statistic, df)).toBeCloseTo(p, 12);
  });

  it('equals exp(-x/2) for 2 degrees of freedom, on both sides of the series/fraction switch', () => {
    for (const x of [0.1, 1, 3.9, 4.1, 20, 80]) {
      expect(chiSquareSurvival(x, 2)).toBeCloseTo(Math.exp(-x / 2), 14);
    }
  });

  it('is 1 at zero and tiny far in the tail', () => {
    expect(chiSquareSurvival(0, 4)).toBe(1);
    expect(chiSquareSurvival(200, 1)).toBeLessThan(1e-40);
    expect(regularizedGammaQ(3, 0)).toBe(1);
  });
});

describe('srmCheck', () => {
  const split = { control: 0.5, buy_now: 0.5 };

  it('passes when exposures follow the split', () => {
    const result = srmCheck({ control: 303, buy_now: 297 }, split, null);
    expect(result.status).toBe('pass');
    expect(result.evidence.pValue as number).toBeGreaterThan(0.8);
    expect(result.summary).toContain('Flagsmith reported no SRM value');
  });

  it('fails on a mismatch, with the chi-square Flagsmith would compute', () => {
    const result = srmCheck({ control: 350, buy_now: 250 }, split, null);
    expect(result.status).toBe('fail');
    // (350-300)^2/300 + (250-300)^2/300
    expect(result.evidence.chiSquare).toBeCloseTo(16.666666666666668, 12);
    expect(result.evidence.pValue as number).toBeCloseTo(chiSquareSurvival(16.666666666666668, 1), 15);
    expect(result.summary).toContain('control 350 vs 300 expected');
  });

  it('checks three-way splits with uneven shares', () => {
    const shares = { control: 0.5, a: 0.25, b: 0.25 };
    expect(srmCheck({ control: 1000, a: 500, b: 500 }, shares, null).status).toBe('pass');
    expect(srmCheck({ control: 1000, a: 600, b: 400 }, shares, null).status).toBe('fail');
  });

  it('is skipped below 100 identities', () => {
    const result = srmCheck({ control: 60, buy_now: 30 }, split, null);
    expect(result.status).toBe('skipped');
    expect(result.evidence.total).toBe(90);
  });

  it("reports Flagsmith's own value when there is one", () => {
    const result = srmCheck({ control: 303, buy_now: 297 }, split, 0.81);
    expect(result.evidence.flagsmithPValue).toBe(0.81);
    expect(result.summary).toContain('Flagsmith reported p = 0.8100');
  });

  it('fails when a variant configured at 0% receives identities', () => {
    const result = srmCheck({ control: 300, a: 300, b: 4 }, { control: 0.5, a: 0.5, b: 0 }, null);
    expect(result.status).toBe('fail');
    expect(result.evidence.zeroShareWithTraffic).toEqual(['b']);
  });

  it('records variants that are not in the split at all', () => {
    const result = srmCheck({ control: 300, buy_now: 300, typo: 12 }, split, null);
    expect(result.evidence.unexpectedVariants).toEqual(['typo']);
  });
});
