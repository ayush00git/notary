// Sample ratio mismatch: did identities land in each variant in the shares the
// experiment was configured with? If not, assignment or exposure logging is
// broken and no result from the experiment can be trusted.
//
// Flagsmith computes this itself, but in the standard flow it always returns
// null: it reads the expected split from the environment default, which the
// rollout endpoint zeroes (Flagsmith/flagsmith#9128). So Notary recomputes it.

import { SRM_MIN_TOTAL_IDENTITIES } from '../stats/flagsmith.ts';
import type { CheckResult, VariantKey } from '../types.ts';

/** Flagsmith's own convention: below this p-value the split is broken. */
export const SRM_P_THRESHOLD = 0.001;

/** ln Γ(x) for x > 0, by the Lanczos approximation (g = 7, 9 terms). */
export function logGamma(x: number): number {
  const coefficients = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059,
    12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (x < 0.5) {
    // Reflection formula keeps accuracy for small x.
    return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x);
  }
  const z = x - 1;
  let series = coefficients[0]!;
  for (let i = 1; i < coefficients.length; i++) series += coefficients[i]! / (z + i);
  const t = z + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(series);
}

const EPSILON = 1e-15;
const TINY = 1e-300;
const MAX_ITERATIONS = 10_000;

/** Regularised upper incomplete gamma Q(a, x) = Γ(a, x) / Γ(a). */
export function regularizedGammaQ(a: number, x: number): number {
  if (x <= 0) return 1;
  const logPrefix = -x + a * Math.log(x) - logGamma(a);

  if (x < a + 1) {
    // Series for the lower function P, which converges fast here; Q = 1 - P.
    let term = 1 / a;
    let sum = term;
    for (let n = 1; n < MAX_ITERATIONS; n++) {
      term *= x / (a + n);
      sum += term;
      if (Math.abs(term) < Math.abs(sum) * EPSILON) break;
    }
    return Math.max(0, 1 - sum * Math.exp(logPrefix));
  }

  // Continued fraction for Q, evaluated by the modified Lentz method.
  let b = x + 1 - a;
  let c = 1 / TINY;
  let d = 1 / b;
  let h = d;
  for (let i = 1; i < MAX_ITERATIONS; i++) {
    const an = -i * (i - a);
    b += 2;
    d = an * d + b;
    if (Math.abs(d) < TINY) d = TINY;
    c = b + an / c;
    if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d;
    const step = d * c;
    h *= step;
    if (Math.abs(step - 1) < EPSILON) break;
  }
  return Math.exp(logPrefix) * h;
}

/** P(X >= statistic) for X chi-square distributed with the given degrees of freedom. */
export function chiSquareSurvival(statistic: number, degreesOfFreedom: number): number {
  return regularizedGammaQ(degreesOfFreedom / 2, statistic / 2);
}

export function srmCheck(
  observed: Record<VariantKey, number>,
  expectedShares: Record<VariantKey, number>,
  reportedPValue: number | null,
): CheckResult {
  const total = Object.keys(expectedShares).reduce((sum, key) => sum + (observed[key] ?? 0), 0);
  const unexpectedVariants = Object.keys(observed).filter((key) => !(key in expectedShares));
  const flagsmithNote =
    reportedPValue === null
      ? ' Flagsmith reported no SRM value for this experiment (it returns null in the standard flow), so this is the only check.'
      : ` Flagsmith reported p = ${formatP(reportedPValue)}.`;
  const baseEvidence = { observed, expectedShares, total, unexpectedVariants, flagsmithPValue: reportedPValue };

  if (total < SRM_MIN_TOTAL_IDENTITIES) {
    return {
      id: 'srm',
      title: 'Sample ratio',
      status: 'skipped',
      summary: `Only ${total} identities so far; the split is checked from ${SRM_MIN_TOTAL_IDENTITIES}.${flagsmithNote}`,
      evidence: baseEvidence,
    };
  }

  // A variant configured at 0% that still received identities is a mismatch on
  // its own; one with no identities adds nothing and is left out of the test.
  const zeroShareWithTraffic = Object.keys(expectedShares).filter(
    (key) => expectedShares[key] === 0 && (observed[key] ?? 0) > 0,
  );
  const tested = Object.keys(expectedShares).filter((key) => expectedShares[key]! > 0);
  const degreesOfFreedom = tested.length - 1;

  let chiSquare = 0;
  const expectedCounts: Record<VariantKey, number> = {};
  for (const key of tested) {
    const expected = total * expectedShares[key]!;
    expectedCounts[key] = expected;
    chiSquare += ((observed[key] ?? 0) - expected) ** 2 / expected;
  }

  if (degreesOfFreedom < 1 && zeroShareWithTraffic.length === 0) {
    return {
      id: 'srm',
      title: 'Sample ratio',
      status: 'skipped',
      summary: `The configured split has only one variant, so there is no ratio to check.${flagsmithNote}`,
      evidence: baseEvidence,
    };
  }

  const pValue = zeroShareWithTraffic.length > 0 ? 0 : chiSquareSurvival(chiSquare, degreesOfFreedom);
  const mismatch = pValue < SRM_P_THRESHOLD;
  const evidence = {
    ...baseEvidence,
    expectedCounts,
    chiSquare,
    degreesOfFreedom,
    pValue,
    threshold: SRM_P_THRESHOLD,
    zeroShareWithTraffic,
  };

  if (!mismatch) {
    return {
      id: 'srm',
      title: 'Sample ratio',
      status: 'pass',
      summary: `Exposures match the configured split (p = ${formatP(pValue)}).${flagsmithNote}`,
      evidence,
    };
  }
  const counts = tested.map((key) => `${key} ${observed[key] ?? 0} vs ${Math.round(expectedCounts[key]!)} expected`);
  const cause =
    zeroShareWithTraffic.length > 0
      ? `${zeroShareWithTraffic.join(', ')} received identities but is configured at 0%`
      : counts.join(', ');
  return {
    id: 'srm',
    title: 'Sample ratio',
    status: 'fail',
    summary: `Exposures do not match the configured split (p = ${formatP(pValue)}: ${cause}); assignment or exposure logging is broken, so results cannot be trusted.${flagsmithNote}`,
    evidence,
  };
}

function formatP(p: number): string {
  return p < 0.0001 ? p.toExponential(1) : p.toFixed(4);
}
