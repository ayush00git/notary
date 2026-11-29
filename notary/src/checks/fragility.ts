// Fragility check: how many conversions does the win rest on?
//
// A clean experiment can still produce a winner by luck, and nothing about the
// data's integrity tells a lucky win from a real one. What can be measured is
// how close the win sits to the bar. The fragility index (Walsh et al., 2014)
// counts how many converters in the winning arm would have had to not convert
// for the result to stop being a win. A win that disappears after one or two
// changed outcomes is the kind a re-run often fails to reproduce.
//
// It never blocks. It warns, so that a person approving the result has to
// accept it by name, and can choose to run the experiment longer instead.

import { inferTreatment, WIN_THRESHOLD } from '../stats/flagsmith.ts';
import type { ArmStats, CheckResult, MetricInfo, MetricResult, VariantKey } from '../types.ts';
import { CONTROL } from '../types.ts';

/** Warn when the win disappears after this many changed outcomes or fewer. */
export const FRAGILE_AT = 3;

/**
 * Smallest number of the treatment's outcomes that, moved against it, take
 * the chance to win to the threshold or below. Higher-is-better: converters
 * become non-converters; lower-is-better: non-converters become converters.
 * Returns null when the metric is not a yes/no metric or the arm runs out.
 */
export function fragilityIndex(
  metric: Pick<MetricInfo, 'aggregation' | 'lowerIsBetter'>,
  control: ArmStats,
  treatment: ArmStats,
  threshold = WIN_THRESHOLD,
): number | null {
  if (metric.aggregation !== 'occurrence') return null;
  const step = metric.lowerIsBetter ? 1 : -1;
  for (let k = 1; k <= treatment.n; k++) {
    const sum = treatment.sum + step * k;
    if (sum < 0 || sum > treatment.n) return null;
    const inference = inferTreatment(metric, control, { n: treatment.n, sum, sumSquares: sum });
    if (!inference || inference.chanceToWin <= threshold) return k;
  }
  return null;
}

export function fragilityCheck(
  metric: Pick<MetricInfo, 'aggregation' | 'lowerIsBetter' | 'name'>,
  result: MetricResult | undefined,
  winners: VariantKey[],
): CheckResult {
  const base = { id: 'fragility', title: 'Win survives a few changed outcomes' };
  if (winners.length === 0) {
    return { ...base, status: 'skipped', summary: 'Flagsmith calls no winner, so there is no win to test.', evidence: {} };
  }
  const control = result?.arms[CONTROL];
  if (metric.aggregation !== 'occurrence' || !control) {
    return {
      ...base,
      status: 'skipped',
      summary: 'The fragility index covers yes/no metrics with a control arm; this metric is not one.',
      evidence: { aggregation: metric.aggregation },
    };
  }
  const arms = winners.map((variant) => {
    const treatment = result?.arms[variant];
    const index = treatment ? fragilityIndex(metric, control, treatment) : null;
    return { variant, fragilityIndex: index, chanceToWin: result?.inference[variant]?.chanceToWin ?? null };
  });
  const fragile = arms.filter((arm) => arm.fragilityIndex !== null && arm.fragilityIndex <= FRAGILE_AT);
  const describe = (arm: (typeof arms)[number]) =>
    `"${arm.variant}" stops winning if ${arm.fragilityIndex} ${metric.lowerIsBetter ? 'more identities had converted' : `of its converters had not converted`}`;
  if (fragile.length > 0) {
    return {
      ...base,
      status: 'warn',
      summary:
        `${fragile.map(describe).join('; ')}. A win that rests on ${FRAGILE_AT} or fewer outcomes is often luck; ` +
        'consider running the experiment longer before shipping.',
      evidence: { threshold: WIN_THRESHOLD, fragileAt: FRAGILE_AT, arms },
    };
  }
  return {
    ...base,
    status: 'pass',
    summary: `${arms.map((arm) => `"${arm.variant}" needs ${arm.fragilityIndex ?? 'more than its whole arm of'} changed outcomes to stop winning`).join('; ')}.`,
    evidence: { threshold: WIN_THRESHOLD, fragileAt: FRAGILE_AT, arms },
  };
}
