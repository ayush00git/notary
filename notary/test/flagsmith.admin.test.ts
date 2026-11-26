import { describe, expect, it } from 'vitest';
import { toExperimentInfo, toReportedResults } from '../src/flagsmith/admin.ts';
import type { ApiExperiment, ApiResults } from '../src/flagsmith/admin.ts';

// Trimmed from a real Flagsmith 2.295.2 response.
const apiExperiment: ApiExperiment = {
  id: 1,
  name: 'Smoke test',
  hypothesis: 'Planted: buy_now converts at 20% against 10% for control.',
  status: 'running',
  feature: {
    id: 7,
    name: 'smoke_checkout',
    multivariate_options: [{ id: 11, key: 'buy_now' }],
  },
  metrics: [
    {
      id: 3,
      metric: 5,
      metric_name: 'Smoke purchase',
      aggregation: 'occurrence',
      direction: 'up',
      expected_direction: 'increase',
    },
    {
      id: 4,
      metric: 6,
      metric_name: 'Checkout errors',
      aggregation: 'count',
      direction: 'down',
      expected_direction: 'not_increase',
    },
  ],
  experiment_rollout: {
    rollout_percentage: 80,
    multivariate_feature_state_values: [{ multivariate_feature_option: 11, percentage_allocation: 30 }],
  },
  started_at: '2026-11-26T18:28:41.861702Z',
  ended_at: null,
};

const events = new Map([
  [5, 'purchase'],
  [6, 'checkout_error'],
]);

describe('toExperimentInfo', () => {
  const info = toExperimentInfo(apiExperiment, 'ENVKEY', events);

  it('gives control whatever the variations do not take', () => {
    expect(info.split).toEqual({ buy_now: 0.3, control: 0.7 });
    expect(info.optionIds).toEqual({ buy_now: 11 });
    expect(info.rolloutPercentage).toBe(80);
  });

  it('carries the identifying fields and dates', () => {
    expect(info.featureName).toBe('smoke_checkout');
    expect(info.environmentKey).toBe('ENVKEY');
    expect(info.startedAt?.toISOString()).toBe('2026-11-26T18:28:41.861Z');
    expect(info.endedAt).toBeNull();
  });

  it('attaches event names and derives guardrail and direction flags', () => {
    const [purchase, errors] = info.metrics;
    expect(purchase).toMatchObject({ metricId: 5, event: 'purchase', lowerIsBetter: false, isGuardrail: false });
    expect(errors).toMatchObject({ metricId: 6, event: 'checkout_error', lowerIsBetter: true, isGuardrail: true });
  });

  it('rejects a variation without a key', () => {
    const unkeyed: ApiExperiment = {
      ...apiExperiment,
      feature: { ...apiExperiment.feature, multivariate_options: [{ id: 11, key: null }] },
    };
    expect(() => toExperimentInfo(unkeyed, 'ENVKEY', events)).toThrow(/no key/);
  });

  it('rejects a metric whose event name is unknown', () => {
    expect(() => toExperimentInfo(apiExperiment, 'ENVKEY', new Map())).toThrow(/No event name/);
  });
});

describe('toReportedResults', () => {
  const apiResults: ApiResults = {
    results: {
      as_of: '2026-11-26T18:28:45.947730Z',
      is_final: false,
      payload: {
        srm_p_value: null,
        metrics: [
          {
            metric_id: 5,
            variants: {
              buy_now: { n: 299, sum: 65, sum_squares: 65 },
              control: { n: 301, sum: 35, sum_squares: 35 },
            },
            inference: {
              buy_now: { lift: 0.87, ci_low: 0.16, ci_high: 1.58, chance_to_win: 0.99 },
            },
          },
        ],
      },
    },
  };

  it('renames fields and keeps the null sample-ratio value', () => {
    const results = toReportedResults(apiResults);
    expect(results?.srmPValue).toBeNull();
    expect(results?.isFinal).toBe(false);
    expect(results?.metrics[0]?.arms.control).toEqual({ n: 301, sum: 35, sumSquares: 35 });
    expect(results?.metrics[0]?.inference.buy_now).toEqual({ lift: 0.87, ciLow: 0.16, ciHigh: 1.58, chanceToWin: 0.99 });
  });

  it('keeps a withheld inference as null', () => {
    const withheld: ApiResults = structuredClone(apiResults);
    withheld.results!.payload!.metrics[0]!.inference.buy_now = null;
    expect(toReportedResults(withheld)?.metrics[0]?.inference.buy_now).toBeNull();
  });

  it('returns null before Flagsmith has computed anything', () => {
    expect(toReportedResults({ results: null })).toBeNull();
    expect(toReportedResults({ results: { as_of: null, is_final: false, payload: null } })).toBeNull();
  });
});
