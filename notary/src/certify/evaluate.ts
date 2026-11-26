// Grades a known-answer run: synthetic users with a planted, known conversion
// rate went through the real pipeline, and these three checks ask in turn
//   delivery  - did every event that was sent get stored?
//   counting  - do Flagsmith's totals equal what was sent?
//   recovery  - does Flagsmith's verdict agree with the planted truth?
//
// Everything here is pure: it only compares data that was already collected.

import { WIN_THRESHOLD } from '../stats/flagsmith.ts';
import { CONTROL } from '../types.ts';
import type {
  CheckResult,
  CheckStatus,
  ConversionEvent,
  ExposureEvent,
  MetricInfo,
  ReportedResults,
  VariantKey,
} from '../types.ts';
import { ledgerTotals } from './ledger.ts';
import type { Ledger } from './ledger.ts';

/** Losing this share of events or more fails the run; any smaller loss is a warning. */
export const LOSS_FAIL_SHARE = 0.01;

export interface KnownAnswerInput {
  /** The true conversion rate given to each variant, e.g. { control: 0.1, buy_now: 0.1 }. */
  planted: Record<VariantKey, number>;
  ledger: Ledger;
  metric: MetricInfo;
  /** Exposure rows stored for the experiment's flag. */
  exposures: ExposureEvent[];
  /** Conversion rows stored for the metric's event. */
  conversions: ConversionEvent[];
  reported: ReportedResults | null;
}

const SAMPLE_SIZE = 5;
const percent = (share: number): string => `${(share * 100).toFixed(1)}%`;

function lossStatus(lost: number, sent: number): CheckStatus {
  if (lost === 0) return 'pass';
  return sent > 0 && lost / sent >= LOSS_FAIL_SHARE ? 'fail' : 'warn';
}

/** Did every exposure and conversion the traffic sent reach Flagsmith's store, unchanged? */
export function deliveryCheck(input: KnownAnswerInput): CheckResult {
  const storedVariants = new Map<string, Set<string | null>>();
  for (const exposure of input.exposures) {
    let variants = storedVariants.get(exposure.identifier);
    if (!variants) storedVariants.set(exposure.identifier, (variants = new Set()));
    variants.add(exposure.variant);
  }
  const storedConverters = new Set(
    input.conversions.filter((c) => c.event === input.metric.event).map((c) => c.identifier),
  );

  const lostExposures: string[] = [];
  const alteredExposures: string[] = [];
  const lostConversions: string[] = [];
  const ledgerIds = new Set<string>();
  let converters = 0;

  for (const user of input.ledger.users) {
    ledgerIds.add(user.identifier);
    const variants = storedVariants.get(user.identifier);
    if (!variants) lostExposures.push(user.identifier);
    else if (variants.size !== 1 || !variants.has(user.variant)) alteredExposures.push(user.identifier);
    if (user.converted) {
      converters += 1;
      if (!storedConverters.has(user.identifier)) lostConversions.push(user.identifier);
    }
  }
  const unexpected = [...storedVariants.keys()].filter((id) => !ledgerIds.has(id));

  const sentExposures = input.ledger.users.length;
  const exposureProblems = lostExposures.length + alteredExposures.length;
  const statuses = [lossStatus(exposureProblems, sentExposures), lossStatus(lostConversions.length, converters)];
  const status: CheckStatus = statuses.includes('fail')
    ? 'fail'
    : statuses.includes('warn') || unexpected.length > 0
      ? 'warn'
      : 'pass';

  const parts: string[] = [];
  if (lostExposures.length > 0) {
    parts.push(`${lostExposures.length} of ${sentExposures} exposures never arrived (${percent(lostExposures.length / sentExposures)})`);
  }
  if (alteredExposures.length > 0) {
    parts.push(`${alteredExposures.length} exposures were stored with a different variant than the user saw`);
  }
  if (lostConversions.length > 0) {
    parts.push(`${lostConversions.length} of ${converters} conversions never arrived (${percent(lostConversions.length / converters)})`);
  }
  if (unexpected.length > 0) {
    parts.push(`${unexpected.length} stored identities were not part of this run`);
  }
  const summary =
    parts.length === 0
      ? `All ${sentExposures} exposures and ${converters} conversions that were sent are stored.`
      : `${parts.join('; ')}.`;

  return {
    id: 'known-answer.delivery',
    title: 'Events delivered',
    status,
    summary,
    evidence: {
      sent: { exposures: sentExposures, conversions: converters },
      lostExposures: lostExposures.length,
      alteredExposures: alteredExposures.length,
      lostConversions: lostConversions.length,
      unexpectedIdentities: unexpected.length,
      sample: {
        lostExposures: lostExposures.slice(0, SAMPLE_SIZE),
        alteredExposures: alteredExposures.slice(0, SAMPLE_SIZE),
        lostConversions: lostConversions.slice(0, SAMPLE_SIZE),
        unexpectedIdentities: unexpected.slice(0, SAMPLE_SIZE),
      },
    },
  };
}

/** Do the per-variant totals Flagsmith reports equal what the traffic actually did? */
export function countingCheck(input: KnownAnswerInput): CheckResult {
  const id = 'known-answer.counting';
  const title = 'Flagsmith counted what was sent';
  const sent = ledgerTotals(input.ledger);
  const metricResult = input.reported?.metrics.find((m) => m.metricId === input.metric.metricId);
  if (!metricResult) {
    return {
      id,
      title,
      status: 'fail',
      summary: 'Flagsmith returned no results for this metric, so nothing could be compared.',
      evidence: { sent },
    };
  }

  const differences: Record<VariantKey, { sent: { users: number; conversions: number }; reported: { users: number; conversions: number } }> = {};
  const variants = new Set([...Object.keys(sent), ...Object.keys(metricResult.arms)]);
  for (const variant of variants) {
    const expected = sent[variant] ?? { users: 0, conversions: 0 };
    const arm = metricResult.arms[variant];
    const reported = { users: arm?.n ?? 0, conversions: arm?.sum ?? 0 };
    if (expected.users !== reported.users || expected.conversions !== reported.conversions) {
      differences[variant] = { sent: expected, reported };
    }
  }

  const mismatched = Object.keys(differences);
  return {
    id,
    title,
    status: mismatched.length === 0 ? 'pass' : 'fail',
    summary:
      mismatched.length === 0
        ? 'Flagsmith reports exactly the users and conversions that were sent, for every variant.'
        : `Flagsmith's totals differ from what was sent for: ${mismatched.join(', ')}.`,
    evidence: { sent, reported: metricResult.arms, differences },
  };
}

/** Relative lift of a treatment's planted rate over control's. Null without a positive control rate. */
function plantedLift(planted: Record<VariantKey, number>, variant: VariantKey): number | null {
  const control = planted[CONTROL];
  const treatment = planted[variant];
  if (control === undefined || treatment === undefined || control <= 0) return null;
  return (treatment - control) / control;
}

/**
 * Does Flagsmith's verdict agree with the truth that was planted? With no real
 * difference it should not declare a winner or a loser; with a real difference
 * its 95% interval should contain the planted lift.
 */
export function recoveryCheck(input: KnownAnswerInput): CheckResult {
  const id = 'known-answer.recovery';
  const title = 'Flagsmith recovered the planted effect';
  const metricResult = input.reported?.metrics.find((m) => m.metricId === input.metric.metricId);
  const treatments = Object.keys(input.planted).filter((variant) => variant !== CONTROL);
  if (!metricResult) {
    return { id, title, status: 'fail', summary: 'Flagsmith returned no results for this metric.', evidence: {} };
  }

  const perVariant: Record<VariantKey, Record<string, unknown>> = {};
  const problems: string[] = [];
  const withheld: string[] = [];

  for (const variant of treatments) {
    const truth = plantedLift(input.planted, variant);
    const inference = metricResult.inference[variant] ?? null;
    perVariant[variant] = { plantedLift: truth, reported: inference };
    if (truth === null) continue;
    if (!inference) {
      withheld.push(variant);
      continue;
    }
    if (truth === 0) {
      const declaredWinner = inference.chanceToWin >= WIN_THRESHOLD;
      const declaredLoser = inference.chanceToWin <= 1 - WIN_THRESHOLD;
      if (declaredWinner || declaredLoser) {
        problems.push(
          `${variant} was declared a ${declaredWinner ? 'winner' : 'loser'} (${percent(inference.chanceToWin)} chance to win) although it was given the same true rate as control`,
        );
      }
    } else if (truth < inference.ciLow || truth > inference.ciHigh) {
      problems.push(
        `${variant}'s planted lift of ${percent(truth)} is outside Flagsmith's 95% interval (${percent(inference.ciLow)} to ${percent(inference.ciHigh)})`,
      );
    }
  }

  let status: CheckStatus = 'pass';
  let summary = 'Flagsmith\'s result agrees with the planted truth for every variant.';
  if (problems.length > 0) {
    // One run cannot tell bad luck from a fault: a correct pipeline still
    // misses by chance about one run in ten (no-difference) or twenty (real effect).
    status = 'warn';
    summary = `${problems.join('; ')}. A sound pipeline does this by chance in roughly 5 to 10% of runs, so repeat the run before reading it as a fault.`;
  } else if (withheld.length === treatments.length && treatments.length > 0) {
    status = 'skipped';
    summary = 'Flagsmith withheld its verdict (too few users or conversions per variant); send more traffic.';
  }

  return { id, title, status, summary, evidence: { planted: input.planted, perVariant, withheld } };
}

export function evaluateKnownAnswer(input: KnownAnswerInput): CheckResult[] {
  return [deliveryCheck(input), countingCheck(input), recoveryCheck(input)];
}
