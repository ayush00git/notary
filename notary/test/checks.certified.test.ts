import { describe, expect, it } from 'vitest';
import { certifiedCheck, certifiedResults, unitValue, verdictOf } from '../src/checks/certified.ts';
import type { Aggregation, ConversionEvent, ExperimentInfo, ExposureEvent, MetricInfo, ReportedResults } from '../src/types.ts';

const start = new Date('2026-11-27T00:00:00Z');
const end = new Date('2026-11-28T00:00:00Z');
const at = (minutes: number) => new Date(start.getTime() + minutes * 60_000);

function metric(id: number, aggregation: Aggregation, event = 'purchase'): MetricInfo {
  return {
    experimentMetricId: id,
    metricId: id,
    name: `${event}_${aggregation}`,
    event,
    aggregation,
    direction: 'up',
    expectedDirection: 'increase',
    lowerIsBetter: false,
    isGuardrail: false,
  };
}

function experimentWith(metrics: MetricInfo[]): ExperimentInfo {
  return {
    id: 1,
    name: 'checkout',
    hypothesis: '',
    status: 'running',
    environmentKey: 'env',
    featureId: 1,
    featureName: 'checkout',
    startedAt: start,
    endedAt: null,
    rolloutPercentage: 100,
    split: { control: 0.5, buy_now: 0.5 },
    optionIds: { buy_now: 10 },
    metrics,
  };
}

const exp = (identifier: string, variant: string | null, minute = 10): ExposureEvent => ({
  identifier,
  variant,
  timestamp: at(minute),
  traits: null,
});
const conv = (identifier: string, minute: number, value: number | null = null, event = 'purchase'): ConversionEvent => ({
  identifier,
  event,
  value,
  timestamp: at(minute),
});

function run(metrics: MetricInfo[], exposures: ExposureEvent[], conversions: ConversionEvent[], exclude = new Set<string>()) {
  return certifiedResults({ experiment: experimentWith(metrics), exposures, conversions, exclude, windowEnd: end });
}

describe('certifiedResults attribution', () => {
  it('counts conversions only at or after the first exposure', () => {
    const [result] = run(
      [metric(1, 'count')],
      [exp('a', 'control', 10), exp('a', 'control', 50)],
      [conv('a', 5), conv('a', 10), conv('a', 30)],
    );
    // The conversion at minute 5 predates the first exposure; minute 10 counts (>=).
    expect(result?.arms.control).toEqual({ n: 1, sum: 2, sumSquares: 4 });
  });

  it('ignores events outside the window, end exclusive', () => {
    const [result] = run(
      [metric(1, 'count')],
      [exp('a', 'control', 10), exp('early', 'control', -1), exp('late', 'control', 24 * 60)],
      [conv('a', 24 * 60 - 1), conv('a', 24 * 60)],
    );
    expect(result?.arms.control).toEqual({ n: 1, sum: 1, sumSquares: 1 });
  });

  it('quarantines identities with several reported variants, null included', () => {
    const [result] = run(
      [metric(1, 'occurrence')],
      [exp('q1', 'control'), exp('q1', 'buy_now'), exp('q2', 'control'), exp('q2', null), exp('a', 'buy_now')],
      [conv('q1', 20), conv('a', 20)],
    );
    expect(Object.keys(result?.arms ?? {})).toEqual(['buy_now']);
    expect(result?.arms.buy_now).toEqual({ n: 1, sum: 1, sumSquares: 1 });
  });

  it("gives a lone null report its own '' arm, as Flagsmith's coalesce does", () => {
    const [result] = run([metric(1, 'occurrence')], [exp('a', null)], []);
    expect(result?.arms['']).toEqual({ n: 1, sum: 0, sumSquares: 0 });
  });

  it('only counts the metric event, and conversions from exposed identities', () => {
    const [result] = run(
      [metric(1, 'count')],
      [exp('a', 'control')],
      [conv('a', 20, null, 'signup'), conv('stranger', 20)],
    );
    expect(result?.arms.control).toEqual({ n: 1, sum: 0, sumSquares: 0 });
  });

  it('drops excluded identities and their conversions', () => {
    const [result] = run(
      [metric(1, 'occurrence')],
      [exp('a', 'buy_now'), exp('forged', 'buy_now')],
      [conv('forged', 20)],
      new Set(['forged']),
    );
    expect(result?.arms.buy_now).toEqual({ n: 1, sum: 0, sumSquares: 0 });
  });

  it('returns nothing for an experiment that never started', () => {
    const experiment = { ...experimentWith([metric(1, 'count')]), startedAt: null };
    expect(certifiedResults({ experiment, exposures: [exp('a', 'control')], conversions: [], exclude: new Set() })).toEqual([]);
  });
});

describe('aggregations', () => {
  const exposures = [exp('a', 'control'), exp('b', 'control')];
  const conversions = [conv('a', 20, 10), conv('a', 30, 20), conv('a', 40, null)];

  it.each([
    ['occurrence', { n: 2, sum: 1, sumSquares: 1 }],
    ['count', { n: 2, sum: 3, sumSquares: 9 }],
    ['sum', { n: 2, sum: 30, sumSquares: 900 }],
    // a: (10 + 20 + 0) / 3 = 10, since a missing value counts as 0; b: no events, so 0.
    ['mean', { n: 2, sum: 10, sumSquares: 100 }],
  ] as const)('%s', (aggregation, expected) => {
    const [result] = run([metric(1, aggregation)], exposures, conversions);
    expect(result?.arms.control).toEqual(expected);
  });

  it('unitValue of no events is 0 for every aggregation', () => {
    for (const aggregation of ['occurrence', 'count', 'sum', 'mean'] as const) {
      expect(unitValue({ aggregation }, [])).toBe(0);
    }
  });
});

/** n identities in `variant`, the first `converted` of them converting once. */
function arm(variant: string, n: number, converted: number) {
  const exposures = Array.from({ length: n }, (_, i) => exp(`${variant}_${i}`, variant));
  const conversions = Array.from({ length: converted }, (_, i) => conv(`${variant}_${i}`, 20));
  return { exposures, conversions };
}

describe('inference and the certified check', () => {
  const m = metric(7, 'occurrence');
  const experiment = experimentWith([m]);
  const control = arm('control', 301, 35);
  const buyNow = arm('buy_now', 299, 65);

  it("reproduces the golden inference from Flagsmith's own results", () => {
    const [result] = run([m], [...control.exposures, ...buyNow.exposures], [...control.conversions, ...buyNow.conversions]);
    expect(result?.inference.buy_now?.lift).toBeCloseTo(0.8695652173913043, 12);
    expect(result?.inference.buy_now?.chanceToWin).toBeCloseTo(0.9919052037892584, 12);
    expect(result?.inference.control).toBeUndefined();
  });

  it('withholds inference below the floors', () => {
    const small = arm('buy_now', 40, 20);
    const [result] = run([m], [...control.exposures, ...small.exposures], [...control.conversions, ...small.conversions]);
    expect(result?.inference.buy_now).toBeNull();
  });

  it('passes when nothing changes', () => {
    const certified = run([m], [...control.exposures, ...buyNow.exposures], [...control.conversions, ...buyNow.conversions]);
    const reported: ReportedResults = { asOf: end, isFinal: false, srmPValue: null, metrics: certified };
    expect(certifiedCheck(reported, certified, experiment).status).toBe('pass');
  });

  it('fails when a winner stops winning without the untrusted identities', () => {
    // 30 forged buy_now identities, all converting, lift a modest real effect over the line.
    const honest = arm('buy_now', 300, 45);
    const forged = Array.from({ length: 30 }, (_, i) => `forged_${i}`);
    const exposures = [...control.exposures, ...honest.exposures, ...forged.map((id) => exp(id, 'buy_now'))];
    const conversions = [...control.conversions, ...honest.conversions, ...forged.map((id) => conv(id, 20))];
    const reportedMetrics = run([m], exposures, conversions);
    const certified = run([m], exposures, conversions, new Set(forged));
    expect(verdictOf(reportedMetrics[0]?.inference.buy_now)).toBe('winning');
    expect(verdictOf(certified[0]?.inference.buy_now)).toBe('inconclusive');

    const reported: ReportedResults = { asOf: end, isFinal: false, srmPValue: null, metrics: reportedMetrics };
    const check = certifiedCheck(reported, certified, experiment);
    expect(check.status).toBe('fail');
    expect(check.summary).toMatch(/"buy_now" on purchase_occurrence: Flagsmith reports 9\d\.\d% chance to win \(winning\), but only \d+\.\d% \(inconclusive\)/);
    expect(check.evidence.verdictFlips).toBe(1);
  });

  it('warns when numbers move but no verdict flips', () => {
    const exposures = [...control.exposures, ...buyNow.exposures, exp('forged', 'buy_now')];
    const conversions = [...control.conversions, ...buyNow.conversions];
    const reported: ReportedResults = { asOf: end, isFinal: false, srmPValue: null, metrics: run([m], exposures, conversions) };
    const certified = run([m], exposures, conversions, new Set(['forged']));
    expect(certifiedCheck(reported, certified, experiment).status).toBe('warn');
  });

  it('verdictOf uses strict thresholds', () => {
    const base = { lift: 0, ciLow: 0, ciHigh: 0 };
    expect(verdictOf({ ...base, chanceToWin: 0.95 })).toBe('inconclusive');
    expect(verdictOf({ ...base, chanceToWin: 0.951 })).toBe('winning');
    expect(verdictOf({ ...base, chanceToWin: 0.05 })).toBe('inconclusive');
    expect(verdictOf({ ...base, chanceToWin: 0.049 })).toBe('losing');
    expect(verdictOf(null)).toBe('collecting data');
  });
});
