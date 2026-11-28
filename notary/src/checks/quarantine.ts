// Quarantine check: is it safe that Flagsmith drops identities that reported
// more than one variant?
//
// Flagsmith quarantines an identity whose exposures carry two distinct values
// and leaves it out of every result (results_query.py, exposures_cte). That is
// harmless when the dropped identities are a random slice of traffic. It is a
// selection when they are not: a flag read before it loads, for example,
// reports a fallback first and the real variant on a later visit, so only
// returning users end up quarantined - and returning users convert more. Then
// Flagsmith's own numbers are biased, whatever the reported variants say.
//
// The check compares the primary metric's conversion rate of the quarantined
// identities with everyone else's (Fisher's exact test, two-sided) and fails
// when the difference is far beyond chance.

import type { CheckResult, ConversionEvent, ExposureEvent, MetricInfo, VariantKey } from '../types.ts';
import type { IdentityVerdict } from './assignment.ts';

/** Same bar as the sample-ratio check: a difference this unlikely is not chance. */
export const QUARANTINE_P_THRESHOLD = 0.001;

export interface QuarantineCheckInput {
  primary: Pick<MetricInfo, 'event' | 'name'>;
  exposures: ExposureEvent[];
  conversions: ConversionEvent[];
  verdicts: Map<string, IdentityVerdict>;
  window: { from: Date; to: Date };
}

const logFactorials: number[] = [0];
function logFactorial(n: number): number {
  for (let k = logFactorials.length; k <= n; k++) logFactorials[k] = (logFactorials[k - 1] as number) + Math.log(k);
  return logFactorials[n] as number;
}

/**
 * Two-sided Fisher's exact test for the 2x2 table [[a, b], [c, d]]: the sum of
 * the probabilities of every table with the same margins that is no more
 * likely than the observed one.
 */
export function fisherExactTwoSided(a: number, b: number, c: number, d: number): number {
  const row1 = a + b;
  const col1 = a + c;
  const n = a + b + c + d;
  const logP = (x: number) =>
    logFactorial(row1) + logFactorial(n - row1) + logFactorial(col1) + logFactorial(n - col1) -
    logFactorial(n) - logFactorial(x) - logFactorial(row1 - x) - logFactorial(col1 - x) - logFactorial(n - row1 - col1 + x);
  const observed = logP(a);
  const lo = Math.max(0, row1 + col1 - n);
  const hi = Math.min(row1, col1);
  let p = 0;
  for (let x = lo; x <= hi; x++) {
    const lp = logP(x);
    // The relative tolerance treats tables tied with the observed one as "no more likely".
    if (lp <= observed + 1e-7) p += Math.exp(lp);
  }
  return Math.min(1, p);
}

const percent = (x: number) => `${(100 * x).toFixed(1)}%`;

export function quarantineCheck(input: QuarantineCheckInput): CheckResult {
  const from = input.window.from.getTime();
  const to = input.window.to.getTime();
  const inWindow = (t: Date) => t.getTime() >= from && t.getTime() < to;

  const firstExposure = new Map<string, number>();
  for (const exposure of input.exposures) {
    if (!inWindow(exposure.timestamp)) continue;
    const t = exposure.timestamp.getTime();
    firstExposure.set(exposure.identifier, Math.min(firstExposure.get(exposure.identifier) ?? t, t));
  }
  const converted = new Set<string>();
  for (const conversion of input.conversions) {
    if (conversion.event !== input.primary.event || !inWindow(conversion.timestamp)) continue;
    const first = firstExposure.get(conversion.identifier);
    if (first !== undefined && conversion.timestamp.getTime() >= first) converted.add(conversion.identifier);
  }

  let qN = 0, qConv = 0, restN = 0, restConv = 0;
  const assignedArms: Record<VariantKey, number> = {};
  for (const id of firstExposure.keys()) {
    const verdict = input.verdicts.get(id);
    const isQuarantined = verdict?.class === 'multi_value';
    const didConvert = converted.has(id);
    if (isQuarantined) {
      qN += 1;
      if (didConvert) qConv += 1;
      const arm = verdict?.recomputed?.inExperiment ? verdict.recomputed.variant : 'not enrolled';
      assignedArms[arm] = (assignedArms[arm] ?? 0) + 1;
    } else {
      restN += 1;
      if (didConvert) restConv += 1;
    }
  }

  const base = { id: 'quarantine', title: 'Identities Flagsmith leaves out are a fair sample' };
  if (qN === 0) {
    return {
      ...base,
      status: 'pass',
      summary: 'No identity reported more than one variant, so Flagsmith left nobody out.',
      evidence: { quarantined: 0, identities: restN },
    };
  }
  const qRate = qConv / qN;
  const restRate = restN === 0 ? 0 : restConv / restN;
  const pValue = fisherExactTwoSided(qConv, qN - qConv, restConv, restN - restConv);
  const evidence = {
    metric: input.primary.name,
    event: input.primary.event,
    quarantined: qN,
    quarantinedConverted: qConv,
    quarantinedRate: qRate,
    others: restN,
    othersConverted: restConv,
    othersRate: restRate,
    pValue,
    threshold: QUARANTINE_P_THRESHOLD,
    quarantinedByAssignedArm: assignedArms,
  };
  const armsText = Object.entries(assignedArms).map(([arm, n]) => `${n} ${arm}`).join(', ');
  const rates = `${qConv} of ${qN} (${percent(qRate)}) converted on "${input.primary.event}", against ${percent(restRate)} for everyone else`;
  if (pValue < QUARANTINE_P_THRESHOLD) {
    return {
      ...base,
      status: 'fail',
      summary:
        `Flagsmith left out ${qN} identities that reported several variants (assigned: ${armsText}), and they are not a fair sample: ${rates} (p = ${pValue.toExponential(1)}). ` +
        'Leaving them out biases Flagsmith\'s result. Something reports one variant first and another later, and it happens to the users who convert.',
      evidence,
    };
  }
  return {
    ...base,
    status: 'pass',
    summary: `Flagsmith left out ${qN} identities that reported several variants (assigned: ${armsText}); ${rates}, which chance explains (p = ${pValue.toFixed(3)}).`,
    evidence,
  };
}
