// False wins. Flagsmith's chance to win is the normal CDF of lift over its
// standard error with a flat prior, i.e. one minus a one-sided p-value. Read
// once, with one arm, a 95% bar gives a false win 5% of the time. Checking the
// results repeatedly and shipping at the first 95%, or adding arms, raises that
// rate. This simulates experiments with no real difference, evaluates them
// exactly as Flagsmith would, and counts how often a winner appears.

import type { ArmStats, CheckResult } from '../types.ts';
import { inferTreatment, WIN_THRESHOLD } from '../stats/flagsmith.ts';
import { createRng } from '../stats/random.ts';

export interface FalseWinDesign {
  treatmentArms: number;
  identitiesPerArm: number;
  /** Conversion rate shared by every arm, since nothing differs. */
  baseRate: number;
  /** How many times the results are read, evenly spaced over the run. */
  looks: number;
  /**
   * Flagsmith's lift test is not symmetric (the delta-method error grows with
   * the treatment mean), so false wins are rarer than 5% on higher-is-better
   * metrics and more common on lower-is-better ones. Default false.
   */
  lowerIsBetter?: boolean;
}

export interface FalseWinOptions {
  threshold?: number;
  simulations?: number;
  seed?: number;
}

/** Warn when the false-win rate is this many times the nominal rate or more. */
export const INFLATION_WARN_RATIO = 1.5;

/** One experiment with no true difference: does any arm ever cross the bar? */
function showsFalseWin(design: FalseWinDesign, threshold: number, binomial: (n: number, p: number) => number): boolean {
  const metric = { aggregation: 'occurrence', lowerIsBetter: design.lowerIsBetter ?? false } as const;
  const conversions = new Array<number>(design.treatmentArms + 1).fill(0);
  let identities = 0;
  for (let look = 1; look <= design.looks; look++) {
    // Each arm gets the identities that arrived since the previous look.
    const target = Math.round((design.identitiesPerArm * look) / design.looks);
    for (let arm = 0; arm < conversions.length; arm++) {
      conversions[arm]! += binomial(target - identities, design.baseRate);
    }
    identities = target;

    const arm = (sum: number): ArmStats => ({ n: identities, sum, sumSquares: sum });
    const control = arm(conversions[0]!);
    for (let t = 1; t < conversions.length; t++) {
      const inference = inferTreatment(metric, control, arm(conversions[t]!));
      if (inference && inference.chanceToWin > threshold) return true;
    }
  }
  return false;
}

export function simulateFalseWinRate(
  design: FalseWinDesign,
  { threshold = WIN_THRESHOLD, simulations = 4000, seed = 1 }: FalseWinOptions = {},
): number {
  const rng = createRng(seed);
  let falseWins = 0;
  for (let i = 0; i < simulations; i++) {
    if (showsFalseWin(design, threshold, rng.binomial)) falseWins += 1;
  }
  return falseWins / simulations;
}

export function falseWinCheck(design: FalseWinDesign, options: FalseWinOptions = {}): CheckResult {
  const { threshold = WIN_THRESHOLD, simulations = 4000, seed = 1 } = options;
  const rate = simulateFalseWinRate(design, { threshold, simulations, seed });
  const nominal = 1 - threshold;
  const percent = (x: number) => `${(100 * x).toFixed(1)}%`;
  const armsText = `${design.treatmentArms} treatment arm${design.treatmentArms === 1 ? '' : 's'}`;
  const looksText = `results read ${design.looks} time${design.looks === 1 ? '' : 's'}`;
  const directionText = design.lowerIsBetter ? ', lower is better' : '';

  return {
    id: 'falsewin',
    title: 'False-win rate',
    status: rate >= INFLATION_WARN_RATIO * nominal ? 'warn' : 'pass',
    summary:
      `Run this way (${armsText}, ${looksText}, ${design.identitiesPerArm} identities per arm${directionText}), an experiment ` +
      `with no real difference shows a winner about ${percent(rate)} of the time, against a nominal ${percent(nominal)}.`,
    evidence: {
      design: { ...design },
      threshold,
      falseWinRate: rate,
      nominalRate: nominal,
      // Binomial standard error of the Monte Carlo estimate itself.
      monteCarloStandardError: Math.sqrt((rate * (1 - rate)) / simulations),
      simulations,
      seed,
    },
  };
}
