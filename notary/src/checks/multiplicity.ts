// Multiple arms. Flagsmith compares every treatment with control on its own at
// 95% and applies no correction, so with several arms the chance that at least
// one of them "wins" by luck is well above 5%. This check measures that chance,
// gives the per-arm bar that keeps it at 5%, and estimates which arm is best.

import { CONTROL } from '../types.ts';
import type { ArmStats, CheckResult, Inference, MetricInfo, MetricResult, VariantKey } from '../types.ts';
import { mean, normalCdf, variance, WIN_THRESHOLD } from '../stats/flagsmith.ts';
import { createRng } from '../stats/random.ts';
import type { Rng } from '../stats/random.ts';

const Z_95 = 1.959963984540054;

export interface MultiplicityOptions {
  /** Monte Carlo draws for each estimate. */
  draws?: number;
  seed?: number;
}

/** Recovers the standard error of the lift from Flagsmith's 95% interval. */
export function standardErrorFromInterval(inference: Inference): number {
  return (inference.ciHigh - inference.ciLow) / (2 * Z_95);
}

/**
 * Under "no difference", every arm's z-score shares the noise of the one
 * control. Split each arm's lift variance into the control part (shared) and
 * the arm's own part, with the delta-method terms Flagsmith uses.
 */
function nullWeights(control: ArmStats, treatment: ArmStats): { shared: number; own: number } {
  const mu = mean(control);
  const controlPart = variance(control) / (control.n * mu ** 2);
  const ownPart = variance(treatment) / (treatment.n * mu ** 2);
  const total = controlPart + ownPart;
  return { shared: Math.sqrt(controlPart / total), own: Math.sqrt(ownPart / total) };
}

/**
 * Simulates the largest arm z-score when nothing differs. Returns the share of
 * draws in which some arm beats the 95% bar, and the bar that only 5% of draws
 * beat (the corrected per-arm threshold, as a chance to win).
 */
function nullMaximum(weights: { shared: number; own: number }[], draws: number, rng: Rng) {
  const maxima: number[] = [];
  for (let i = 0; i < draws; i++) {
    const sharedNoise = rng.normal();
    let max = -Infinity;
    for (const w of weights) max = Math.max(max, w.shared * sharedNoise + w.own * rng.normal());
    maxima.push(max);
  }
  const familyWiseRate = maxima.filter((z) => normalCdf(z) > WIN_THRESHOLD).length / draws;
  maxima.sort((a, b) => a - b);
  const correctedZ = maxima[Math.floor(WIN_THRESHOLD * draws)]!;
  return { familyWiseRate, correctedThreshold: normalCdf(correctedZ) };
}

/**
 * Chance each arm (control included, at lift 0) is the best, drawing each lift
 * from its normal posterior. The control-noise part of each lift is drawn once
 * per round and shared, because a lucky control lowers every arm's lift.
 */
function probabilityBest(
  arms: { key: VariantKey; inference: Inference; treatment: ArmStats }[],
  control: ArmStats,
  lowerIsBetter: boolean,
  draws: number,
  rng: Rng,
): Record<VariantKey, number> {
  const controlSd = Math.sqrt(variance(control) / control.n) / mean(control);
  const spreads = arms.map(({ inference, treatment }) => {
    // The delta-method control term of the lift's variance is (μT/μC)² · Var(C)/(n·μC²).
    const shared = (mean(treatment) / mean(control)) * controlSd;
    const total = standardErrorFromInterval(inference);
    return { shared, own: Math.sqrt(Math.max(0, total ** 2 - shared ** 2)) };
  });
  const sign = lowerIsBetter ? -1 : 1;
  const wins: Record<VariantKey, number> = { [CONTROL]: 0 };
  for (const { key } of arms) wins[key] = 0;

  for (let i = 0; i < draws; i++) {
    const controlNoise = rng.normal();
    let bestKey: VariantKey = CONTROL;
    let bestValue = 0;
    arms.forEach(({ key, inference }, index) => {
      const spread = spreads[index]!;
      const lift = inference.lift - spread.shared * controlNoise + spread.own * rng.normal();
      if (sign * lift > bestValue) {
        bestValue = sign * lift;
        bestKey = key;
      }
    });
    wins[bestKey]! += 1;
  }
  for (const key of Object.keys(wins)) wins[key] = wins[key]! / draws;
  return wins;
}

export function multiplicityCheck(
  result: MetricResult,
  metric: MetricInfo,
  { draws = 20_000, seed = 1 }: MultiplicityOptions = {},
): CheckResult {
  const base = { id: 'multiplicity', title: `Multiple arms: ${metric.name}` };
  const control = result.arms[CONTROL];
  const arms = Object.entries(result.inference).flatMap(([key, inference]) => {
    const treatment = result.arms[key];
    return inference && treatment ? [{ key, inference, treatment }] : [];
  });

  if (arms.length === 0 || !control || mean(control) <= 0) {
    return { ...base, status: 'skipped', summary: 'No arm has a result for this metric yet.', evidence: { arms: [] } };
  }
  if (arms.length === 1) {
    return {
      ...base,
      status: 'pass',
      summary: 'Only one treatment arm, so the 95% bar needs no correction.',
      evidence: { treatmentArms: 1, perArmThreshold: WIN_THRESHOLD },
    };
  }

  const rng = createRng(seed);
  const { familyWiseRate, correctedThreshold } = nullMaximum(
    arms.map(({ treatment }) => nullWeights(control, treatment)),
    draws,
    rng,
  );
  const best = probabilityBest(arms, control, metric.lowerIsBetter, draws, rng);
  const uncorrectedWinners = arms.filter((a) => a.inference.chanceToWin > WIN_THRESHOLD).map((a) => a.key);
  const correctedWinners = arms.filter((a) => a.inference.chanceToWin > correctedThreshold).map((a) => a.key);
  const lostWinners = uncorrectedWinners.filter((key) => !correctedWinners.includes(key));

  const k = arms.length;
  const percent = (x: number, digits = 1) => `${(100 * x).toFixed(digits)}%`;
  let verdict: string;
  if (uncorrectedWinners.length === 0) verdict = 'No arm wins at either bar.';
  else if (lostWinners.length === 0) verdict = `${correctedWinners.join(', ')} still win${correctedWinners.length === 1 ? 's' : ''} at the corrected bar.`;
  else verdict = `${lostWinners.join(', ')} win${lostWinners.length === 1 ? 's' : ''} only without the correction; treat as not yet proven.`;

  return {
    ...base,
    status: lostWinners.length > 0 ? 'warn' : 'pass',
    summary:
      `With ${k} treatment arms each checked at 95%, a metric with no real difference shows at least one winner ` +
      `about ${percent(familyWiseRate)} of the time. Corrected per-arm bar: ${percent(correctedThreshold)}. ${verdict}`,
    evidence: {
      treatmentArms: k,
      familyWiseFalseWinRate: familyWiseRate,
      independentBound: 1 - WIN_THRESHOLD ** k,
      perArmThreshold: WIN_THRESHOLD,
      correctedThreshold,
      chanceToWin: Object.fromEntries(arms.map((a) => [a.key, a.inference.chanceToWin])),
      uncorrectedWinners,
      correctedWinners,
      probabilityBest: best,
      draws,
      seed,
    },
  };
}
