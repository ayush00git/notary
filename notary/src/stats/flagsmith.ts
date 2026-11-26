// A faithful port of Flagsmith's results statistics (api/experimentation/stats.py
// and the floors in services.py, release 2.295.2).
//
// Notary uses this to recompute a result after removing identities it does not
// trust, with the same arithmetic Flagsmith used for the original number. Any
// difference between the two is then down to the data, not the maths.

import type { Aggregation, ArmStats, Inference } from '../types.ts';

/** Per-arm floors below which Flagsmith shows "collecting data" instead of a result. */
export const MIN_IDENTITIES_PER_VARIANT = 50;
export const MIN_CONVERSIONS_PER_VARIANT = 5;
/** Flagsmith only runs its sample-ratio check from this many identities. */
export const SRM_MIN_TOTAL_IDENTITIES = 100;
/** A variant is "winning" above this chance to beat control, "losing" below 1 minus it. */
export const WIN_THRESHOLD = 0.95;

const Z_95 = 1.959963984540054;

export function mean(arm: ArmStats): number {
  return arm.sum / arm.n;
}

/** Sample variance of the per-identity values, from the three running totals. */
export function variance(arm: ArmStats): number {
  return Math.max(0, (arm.sumSquares - arm.sum ** 2 / arm.n) / (arm.n - 1));
}

/** erf(x) for x >= 0, by a series with only positive terms (no cancellation). */
function erfPositive(x: number): number {
  let term = x;
  let total = x;
  for (let n = 1; n < 400; n++) {
    term *= (2 * x * x) / (2 * n + 1);
    total += term;
    if (term < total * 1e-17) break;
  }
  return (2 / Math.sqrt(Math.PI)) * Math.exp(-x * x) * total;
}

/** Standard normal CDF. Matches Python's NormalDist().cdf to about 1e-15. */
export function normalCdf(z: number): number {
  if (Number.isNaN(z)) return NaN;
  const x = Math.abs(z) / Math.SQRT2;
  let upperTail: number; // P(Z > |z|)
  if (x < 5) {
    upperTail = 0.5 * (1 - erfPositive(x));
  } else {
    // Asymptotic expansion of erfc; beyond here the tail is below 1e-12.
    const x2 = x * x;
    upperTail = 0.5 * (Math.exp(-x2) / (x * Math.sqrt(Math.PI))) * (1 - 1 / (2 * x2) + 3 / (4 * x2 * x2));
  }
  return z >= 0 ? 1 - upperTail : upperTail;
}

/**
 * Flagsmith's `compare_to_control`: relative lift with a delta-method standard
 * error, a 95% interval, and chance to win as the share of a normal curve above
 * zero. Null when inference is undefined.
 */
export function compareToControl(control: ArmStats, treatment: ArmStats): Inference | null {
  if (control.n < 2 || treatment.n < 2 || mean(control) <= 0) return null;

  const controlMean = mean(control);
  const treatmentMean = mean(treatment);
  const lift = (treatmentMean - controlMean) / controlMean;
  const liftVariance =
    variance(treatment) / (treatment.n * controlMean ** 2) +
    (treatmentMean ** 2 * variance(control)) / (control.n * controlMean ** 4);
  const standardError = Math.sqrt(liftVariance);

  if (standardError === 0) {
    const certainty = lift === 0 ? 0.5 : lift > 0 ? 1 : 0;
    return { lift, ciLow: lift, ciHigh: lift, chanceToWin: certainty };
  }
  return {
    lift,
    ciLow: lift - Z_95 * standardError,
    ciHigh: lift + Z_95 * standardError,
    chanceToWin: normalCdf(lift / standardError),
  };
}

/**
 * Flagsmith's `_infer_treatment`: applies the product floors, then compares,
 * then flips chance to win for lower-is-better metrics.
 */
export function inferTreatment(
  metric: { aggregation: Aggregation; lowerIsBetter: boolean },
  control: ArmStats | undefined,
  treatment: ArmStats,
): Inference | null {
  if (!control || control.n < MIN_IDENTITIES_PER_VARIANT || treatment.n < MIN_IDENTITIES_PER_VARIANT) {
    return null;
  }
  if (
    metric.aggregation === 'occurrence' &&
    (control.sum < MIN_CONVERSIONS_PER_VARIANT || treatment.sum < MIN_CONVERSIONS_PER_VARIANT)
  ) {
    return null;
  }
  const inference = compareToControl(control, treatment);
  if (inference && metric.lowerIsBetter) {
    return { ...inference, chanceToWin: 1 - inference.chanceToWin };
  }
  return inference;
}

/** Builds arm totals from one value per identity (0/1 for occurrence metrics). */
export function armStatsFromValues(values: Iterable<number>): ArmStats {
  let n = 0;
  let sum = 0;
  let sumSquares = 0;
  for (const v of values) {
    n += 1;
    sum += v;
    sumSquares += v * v;
  }
  return { n, sum, sumSquares };
}
