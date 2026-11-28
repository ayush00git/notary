import { describe, expect, it } from 'vitest';
import { guardrailCheck } from '../src/checks/guardrails.ts';
import type { GuardrailArm } from '../src/checks/guardrails.ts';
import { compareToControl } from '../src/stats/flagsmith.ts';
import type { ArmStats, ExperimentInfo, MetricInfo, ReportedResults } from '../src/types.ts';

const errors: MetricInfo = {
  experimentMetricId: 2,
  metricId: 20,
  name: 'client_error',
  event: 'client_error',
  aggregation: 'occurrence',
  direction: 'down',
  expectedDirection: 'not_increase',
  lowerIsBetter: true,
  isGuardrail: true,
};

const experiment: ExperimentInfo = {
  id: 1,
  name: 'one-click checkout',
  hypothesis: '',
  status: 'running',
  environmentKey: 'env',
  featureId: 1,
  featureName: 'checkout',
  startedAt: null,
  endedAt: null,
  rolloutPercentage: 100,
  split: { control: 0.5, buy_now: 0.5 },
  optionIds: { buy_now: 11 },
  metrics: [errors],
};

const arm = (n: number, x: number): ArmStats => ({ n, sum: x, sumSquares: x });

/** Results as Flagsmith reports them, including its floors (via the real port). */
function results(control: ArmStats, buyNow: ArmStats): ReportedResults {
  const floorsMet = control.n >= 50 && buyNow.n >= 50 && control.sum >= 5 && buyNow.sum >= 5;
  const inference = floorsMet ? compareToControl(control, buyNow) : null;
  return {
    asOf: null,
    isFinal: false,
    srmPValue: null,
    metrics: [{ metricId: 20, arms: { control, buy_now: buyNow }, inference: { buy_now: inference } }],
  };
}

const arms = (check: ReturnType<typeof guardrailCheck>) => check.evidence.arms as GuardrailArm[];

describe('guardrailCheck', () => {
  it('is clear when errors do not rise', () => {
    const check = guardrailCheck(experiment, results(arm(500, 20), arm(500, 19)));
    expect(check.status).toBe('pass');
    expect(check.affects).toBeUndefined();
    expect(arms(check)[0]!.state).toBe('clear');
    expect(arms(check)[0]!.source).toBe('flagsmith');
  });

  it('is breached when Flagsmith shows errors rising', () => {
    const check = guardrailCheck(experiment, results(arm(500, 20), arm(500, 45)));
    expect(check.status).toBe('fail');
    expect(arms(check)[0]!.flagsmith!.chanceBadDirection).toBeGreaterThan(0.95);
    // The failure names the variant it concerns, so only that one is ruled out.
    expect(check.affects).toEqual(['buy_now']);
  });

  it('catches a breach Flagsmith cannot see: zero control errors', () => {
    // Errors counted per identity: control's mean is 0, so Flagsmith gives no inference.
    const counted: MetricInfo = { ...errors, aggregation: 'count' };
    const reported = results(arm(500, 0), arm(500, 40));
    reported.metrics[0]!.inference.buy_now = null;
    const check = guardrailCheck({ ...experiment, metrics: [counted] }, reported);
    const a = arms(check)[0]!;
    expect(a.state).toBe('breached');
    expect(a.source).toBe('fallback');
    expect(a.blindReason).toContain("control's mean is 0");
    expect(a.fallback!.chanceBadDirection).toBeGreaterThan(0.999);
    expect(check.status).toBe('fail');
    expect(check.summary).toContain('Flagsmith shows no result for client_error on buy_now');
  });

  it('catches the same breach on an occurrence metric, where the 5-event floor hides it', () => {
    const check = guardrailCheck(experiment, results(arm(500, 0), arm(500, 40)));
    const a = arms(check)[0]!;
    expect(a.state).toBe('breached');
    expect(a.blindReason).toContain('fewer than 5 events');
    expect(a.fallback!.method).toContain('Agresti-Caffo');
  });

  it('is blind, not breached, below the floors with no clear harm', () => {
    const check = guardrailCheck(experiment, results(arm(40, 1), arm(40, 1)));
    const a = arms(check)[0]!;
    expect(a.state).toBe('blind');
    expect(a.blindReason).toContain('fewer than 50 identities');
    expect(a.fallback).not.toBeNull();
    expect(check.status).toBe('warn');
  });

  it('reads "should not decrease" guardrails the other way', () => {
    const revenue: MetricInfo = { ...errors, name: 'revenue', direction: 'up', expectedDirection: 'not_decrease', lowerIsBetter: false };
    const check = guardrailCheck({ ...experiment, metrics: [revenue] }, results(arm(500, 60), arm(500, 30)));
    expect(arms(check)[0]!.state).toBe('breached');
  });

  it('uses a Welch difference of means for non-occurrence metrics', () => {
    const latency: MetricInfo = { ...errors, name: 'latency', aggregation: 'mean' };
    const reported: ReportedResults = {
      asOf: null,
      isFinal: false,
      srmPValue: null,
      metrics: [
        {
          metricId: 20,
          arms: { control: { n: 100, sum: 0, sumSquares: 0 }, buy_now: { n: 100, sum: 5000, sumSquares: 300_000 } },
          inference: { buy_now: null },
        },
      ],
    };
    const a = arms(guardrailCheck({ ...experiment, metrics: [latency] }, reported))[0]!;
    expect(a.fallback!.method).toContain('Welch');
    expect(a.fallback!.difference).toBe(50);
    expect(a.state).toBe('breached');
  });

  it('is skipped without guardrails', () => {
    expect(guardrailCheck({ ...experiment, metrics: [] }, results(arm(500, 20), arm(500, 20))).status).toBe('skipped');
  });
});
