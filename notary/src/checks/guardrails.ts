// Guardrails: metrics that must not move the wrong way (errors, latency,
// refunds). Flagsmith can be blind to exactly the guardrails that matter most:
// it withholds inference when control's mean is 0, so a variant that errors
// constantly against a control with zero errors shows nothing. It also shows
// nothing below its 50-identity and 5-conversion floors. For a blind guardrail
// Notary adds its own comparison that works with zero control events.

import { CONTROL } from '../types.ts';
import type { ArmStats, CheckResult, ExperimentInfo, MetricInfo, ReportedResults, VariantKey } from '../types.ts';
import { mean, MIN_CONVERSIONS_PER_VARIANT, MIN_IDENTITIES_PER_VARIANT, normalCdf, variance } from '../stats/flagsmith.ts';
import { standardErrorFromInterval } from './multiplicity.ts';

/** A guardrail is breached when the chance it moved the bad way is above this. */
export const BREACH_THRESHOLD = 0.95;

export type GuardrailState = 'clear' | 'breached' | 'blind';

export interface Fallback {
  method: string;
  controlMean: number;
  treatmentMean: number;
  difference: number;
  standardError: number;
  chanceBadDirection: number;
}

export interface GuardrailArm {
  metric: string;
  arm: VariantKey;
  state: GuardrailState;
  /** Which comparison decided the state. */
  source: 'flagsmith' | 'fallback' | 'none';
  /** Why Flagsmith gave no inference, when it did not. */
  blindReason: string | null;
  flagsmith: { lift: number; ciLow: number; ciHigh: number; chanceBadDirection: number } | null;
  fallback: Fallback | null;
}

/** Why Flagsmith withheld inference for this arm, mirroring its own rules. */
function blindReason(metric: MetricInfo, control: ArmStats | undefined, treatment: ArmStats | undefined): string {
  if (!control || !treatment) return 'no exposures recorded for this arm or control';
  if (control.n < MIN_IDENTITIES_PER_VARIANT || treatment.n < MIN_IDENTITIES_PER_VARIANT) {
    return `fewer than ${MIN_IDENTITIES_PER_VARIANT} identities in an arm`;
  }
  if (
    metric.aggregation === 'occurrence' &&
    (control.sum < MIN_CONVERSIONS_PER_VARIANT || treatment.sum < MIN_CONVERSIONS_PER_VARIANT)
  ) {
    return `fewer than ${MIN_CONVERSIONS_PER_VARIANT} events in an arm`;
  }
  if (mean(control) <= 0) return "control's mean is 0, so a relative lift is undefined";
  return 'Flagsmith returned no inference';
}

/** P(the metric moved the bad way) for a normal estimate of the change. */
function chanceBad(metric: MetricInfo, change: number, standardError: number): number {
  const chanceUp = standardError > 0 ? normalCdf(change / standardError) : change > 0 ? 1 : change < 0 ? 0 : 0.5;
  return metric.expectedDirection === 'not_decrease' ? 1 - chanceUp : chanceUp;
}

/**
 * Absolute difference of means instead of Flagsmith's relative lift, so a zero
 * control is fine. For 0/1 metrics, Agresti-Caffo: add one event and one
 * non-event to each arm, which keeps the variance positive when an arm has no
 * events. For other metrics, the plain (Welch) standard error.
 */
function fallbackComparison(metric: MetricInfo, control: ArmStats, treatment: ArmStats): Fallback | null {
  if (control.n < 2 || treatment.n < 2) return null;
  let controlMean: number;
  let treatmentMean: number;
  let standardError: number;
  let method: string;
  if (metric.aggregation === 'occurrence') {
    controlMean = (control.sum + 1) / (control.n + 2);
    treatmentMean = (treatment.sum + 1) / (treatment.n + 2);
    standardError = Math.sqrt(
      (controlMean * (1 - controlMean)) / (control.n + 2) + (treatmentMean * (1 - treatmentMean)) / (treatment.n + 2),
    );
    method = 'Agresti-Caffo difference of rates (one event and one non-event added to each arm)';
  } else {
    controlMean = mean(control);
    treatmentMean = mean(treatment);
    standardError = Math.sqrt(variance(control) / control.n + variance(treatment) / treatment.n);
    method = 'difference of means with a Welch standard error';
  }
  const difference = treatmentMean - controlMean;
  return {
    method,
    controlMean,
    treatmentMean,
    difference,
    standardError,
    chanceBadDirection: chanceBad(metric, difference, standardError),
  };
}

function assessArm(metric: MetricInfo, arm: VariantKey, results: ReportedResults): GuardrailArm {
  const metricResult = results.metrics.find((m) => m.metricId === metric.metricId);
  const control = metricResult?.arms[CONTROL];
  const treatment = metricResult?.arms[arm];
  const inference = metricResult?.inference[arm] ?? null;

  if (inference) {
    const chanceBadDirection = chanceBad(metric, inference.lift, standardErrorFromInterval(inference));
    return {
      metric: metric.name,
      arm,
      state: chanceBadDirection > BREACH_THRESHOLD ? 'breached' : 'clear',
      source: 'flagsmith',
      blindReason: null,
      flagsmith: { lift: inference.lift, ciLow: inference.ciLow, ciHigh: inference.ciHigh, chanceBadDirection },
      fallback: null,
    };
  }

  const fallback = control && treatment ? fallbackComparison(metric, control, treatment) : null;
  const breached = fallback !== null && fallback.chanceBadDirection > BREACH_THRESHOLD;
  return {
    metric: metric.name,
    arm,
    state: breached ? 'breached' : 'blind',
    source: fallback ? 'fallback' : 'none',
    blindReason: blindReason(metric, control, treatment),
    flagsmith: null,
    fallback,
  };
}

export function guardrailCheck(experiment: ExperimentInfo, results: ReportedResults): CheckResult {
  const guardrails = experiment.metrics.filter((m) => m.isGuardrail);
  const treatments = Object.keys(experiment.split).filter((key) => key !== CONTROL);
  const base = { id: 'guardrails', title: 'Guardrails' };

  if (guardrails.length === 0) {
    return { ...base, status: 'skipped', summary: 'This experiment has no guardrail metrics.', evidence: { arms: [] } };
  }

  const arms = guardrails.flatMap((metric) => treatments.map((arm) => assessArm(metric, arm, results)));
  const breached = arms.filter((a) => a.state === 'breached');
  const blind = arms.filter((a) => a.state === 'blind');
  const hiddenBreaches = breached.filter((a) => a.source === 'fallback');
  const label = (a: GuardrailArm) => `${a.metric} on ${a.arm}`;

  let status: CheckResult['status'] = 'pass';
  let summary = `All ${arms.length} guardrail comparisons are clear.`;
  if (breached.length > 0) {
    status = 'fail';
    summary = `Guardrail breached: ${breached.map(label).join(', ')}.`;
    if (hiddenBreaches.length > 0) {
      summary += ` Flagsmith shows no result for ${hiddenBreaches.map(label).join(', ')} (${hiddenBreaches[0]!.blindReason}); Notary's own comparison found it.`;
    }
  } else if (blind.length > 0) {
    status = 'warn';
    summary = `Flagsmith cannot see ${blind.map(label).join(', ')} (${blind[0]!.blindReason}); Notary's own comparison shows no breach yet.`;
  }

  const result: CheckResult = { ...base, status, summary, evidence: { breachThreshold: BREACH_THRESHOLD, arms } };
  // A breach rules out the variants that breached, not the whole experiment.
  if (breached.length > 0) result.affects = [...new Set(breached.map((a) => a.arm))];
  return result;
}
