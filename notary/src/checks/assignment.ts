// Assignment check: does each identity's reported variant match what
// Flagsmith's own bucketing says it should have seen?
//
// Flagsmith trusts the `$flag_exposure` events the app sends: the reported
// value IS the identity's arm (api/experimentation/results_query.py,
// exposures_cte). Nothing on the server re-checks it against the bucketing, so
// a buggy SDK wrapper or anyone holding the public client key can put
// identities in the wrong arm. This check recomputes every identity's
// assignment and names the ones that disagree.

import type {
  Assignment,
  CheckResult,
  ExperimentInfo,
  ExposureEvent,
  VariantKey,
  VariantResolver,
} from '../types.ts';

export type IdentityClass =
  | 'ok'
  | 'mismatch'
  | 'multi_value'
  | 'not_enrolled'
  | 'unknown_variant'
  | 'no_variant';

export interface IdentityVerdict {
  identifier: string;
  class: IdentityClass;
  /** Distinct variants the app reported, in first-seen order. */
  reported: (VariantKey | null)[];
  /** What Flagsmith's bucketing says. Absent when the identity was not resolved. */
  recomputed?: Assignment;
}

export interface AssignmentCheckInput {
  experiment: ExperimentInfo;
  exposures: ExposureEvent[];
  resolver: VariantResolver;
  /** How many identities to resolve at once. */
  concurrency?: number;
  /** Share of untrusted identities (0..1) at which the check fails. */
  failShare?: number;
}

export interface AssignmentCheckOutput {
  result: CheckResult;
  verdicts: Map<string, IdentityVerdict>;
  /** Every untrusted identity. */
  excluded: Set<string>;
  /**
   * Identities to count in the variant Flagsmith assigned them instead of where
   * they reported: every mismatch, and every enrolled identity that reported
   * several variants. Flagsmith drops the latter from its results; leaving them
   * out of the "as assigned" rebuild too would keep any selection that the drop
   * makes (a bug can put converters there disproportionately).
   */
  reassigned: Map<string, VariantKey>;
}

const DEFAULT_CONCURRENCY = 8;
const DEFAULT_FAIL_SHARE = 0.01;
const SAMPLE_SIZE = 10;

/**
 * Classes that make an identity untrusted. multi_value is not one: Flagsmith already
 * leaves those out of its results, and the quarantine check judges whether that is safe.
 */
const UNTRUSTED: ReadonlySet<IdentityClass> = new Set(['mismatch', 'not_enrolled', 'unknown_variant', 'no_variant']);

interface IdentityExposures {
  identifier: string;
  reported: (VariantKey | null)[];
  firstTraits: Record<string, unknown> | null;
}

/** One entry per identifier: its distinct reported variants and the traits on its earliest exposure. */
export function groupExposures(exposures: ExposureEvent[]): IdentityExposures[] {
  const sorted = [...exposures].sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
  const byIdentifier = new Map<string, IdentityExposures>();
  for (const exposure of sorted) {
    const entry = byIdentifier.get(exposure.identifier);
    if (!entry) {
      byIdentifier.set(exposure.identifier, {
        identifier: exposure.identifier,
        reported: [exposure.variant],
        firstTraits: exposure.traits,
      });
    } else if (!entry.reported.includes(exposure.variant)) {
      entry.reported.push(exposure.variant);
    }
  }
  return [...byIdentifier.values()];
}

/** Classifies what can be decided without the resolver; returns null when the identity must be resolved. */
function classifyReported(entry: IdentityExposures, experiment: ExperimentInfo): IdentityClass | null {
  // Flagsmith counts null as '' when deciding quarantine, so null next to any
  // real key is also two distinct values.
  if (entry.reported.length > 1) return 'multi_value';
  const variant = entry.reported[0] ?? null;
  if (variant === null) return 'no_variant';
  if (!(variant in experiment.split)) return 'unknown_variant';
  return null;
}

function classifyResolved(reported: VariantKey, recomputed: Assignment): IdentityClass {
  if (!recomputed.inExperiment) return 'not_enrolled';
  return recomputed.variant === reported ? 'ok' : 'mismatch';
}

/** Runs `task` over `items` with at most `limit` in flight. */
async function mapWithLimit<T, R>(items: T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index] as T);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function verdictFor(
  entry: IdentityExposures,
  experiment: ExperimentInfo,
  resolver: VariantResolver,
): Promise<IdentityVerdict> {
  const early = classifyReported(entry, experiment);
  if (early === 'multi_value') {
    // Still resolved: its assignment is where the "as assigned" rebuild counts it.
    const recomputed = await resolver.resolve(entry.identifier, entry.firstTraits);
    return { identifier: entry.identifier, class: early, reported: entry.reported, recomputed };
  }
  if (early) return { identifier: entry.identifier, class: early, reported: entry.reported };
  const recomputed = await resolver.resolve(entry.identifier, entry.firstTraits);
  const reported = entry.reported[0] as VariantKey;
  return {
    identifier: entry.identifier,
    class: classifyResolved(reported, recomputed),
    reported: entry.reported,
    recomputed,
  };
}

/**
 * For each mismatch, the arm it was counted in gained an identity and the arm
 * it belongs to lost one. A bug or attack that favours one arm shows up as
 * gains concentrated on that arm.
 */
export function mismatchFlow(verdicts: Iterable<IdentityVerdict>): Record<VariantKey, { gained: number; lost: number }> {
  const flow: Record<VariantKey, { gained: number; lost: number }> = {};
  const bump = (variant: VariantKey, field: 'gained' | 'lost') => {
    flow[variant] ??= { gained: 0, lost: 0 };
    flow[variant][field] += 1;
  };
  for (const verdict of verdicts) {
    if (verdict.class !== 'mismatch' || !verdict.recomputed) continue;
    bump(verdict.reported[0] as VariantKey, 'gained');
    bump(verdict.recomputed.variant, 'lost');
  }
  return flow;
}

function countClasses(verdicts: Iterable<IdentityVerdict>): Record<IdentityClass, number> {
  const counts: Record<IdentityClass, number> = {
    ok: 0,
    mismatch: 0,
    multi_value: 0,
    not_enrolled: 0,
    unknown_variant: 0,
    no_variant: 0,
  };
  for (const verdict of verdicts) counts[verdict.class] += 1;
  return counts;
}

function percent(share: number): string {
  return `${(share * 100).toFixed(1)}%`;
}

/** Names the arm that gained the most wrongly counted identities, when one arm got most of them. */
function skewSentence(flow: Record<VariantKey, { gained: number; lost: number }>, mismatches: number): string {
  const top = Object.entries(flow).sort((a, b) => b[1].gained - a[1].gained)[0];
  if (!top || mismatches === 0) return '';
  const [variant, { gained }] = top;
  if (gained / mismatches < 0.8) return ' Mismatches are spread across arms.';
  return ` ${gained} of ${mismatches} mismatches were counted in "${variant}", so the error favours that arm.`;
}

function buildResult(verdicts: IdentityVerdict[], failShare: number): CheckResult {
  const counts = countClasses(verdicts);
  const untrusted = verdicts.filter((v) => UNTRUSTED.has(v.class));
  const share = verdicts.length === 0 ? 0 : untrusted.length / verdicts.length;
  const flow = mismatchFlow(verdicts);
  const status = untrusted.length === 0 ? 'pass' : share >= failShare ? 'fail' : 'warn';
  const summary =
    untrusted.length === 0
      ? `All ${verdicts.length} exposed identities saw the variant Flagsmith assigns them` +
        (counts.multi_value > 0
          ? ` (${counts.multi_value} reported several variants: Flagsmith leaves them out of its results, and the "as assigned" rebuild counts them in the variant they were assigned).`
          : '.')
      : `${untrusted.length} of ${verdicts.length} exposed identities (${percent(share)}) report a variant ` +
        `Flagsmith's bucketing did not give them.` +
        skewSentence(flow, counts.mismatch);
  return {
    id: 'assignment',
    title: 'Reported variants match Flagsmith bucketing',
    status,
    summary,
    evidence: {
      identities: verdicts.length,
      counts,
      untrusted: untrusted.length,
      untrustedShare: share,
      failShare,
      mismatchFlow: flow,
      sample: untrusted.slice(0, SAMPLE_SIZE).map((v) => ({
        identifier: v.identifier,
        class: v.class,
        reported: v.reported,
        recomputed: v.recomputed ?? null,
      })),
    },
  };
}

export async function assignmentCheck(input: AssignmentCheckInput): Promise<AssignmentCheckOutput> {
  const { experiment, exposures, resolver } = input;
  const failShare = input.failShare ?? DEFAULT_FAIL_SHARE;
  const entries = groupExposures(exposures);
  const verdictList = await mapWithLimit(entries, input.concurrency ?? DEFAULT_CONCURRENCY, (entry) =>
    verdictFor(entry, experiment, resolver),
  );
  const verdicts = new Map(verdictList.map((v) => [v.identifier, v]));
  const excluded = new Set(verdictList.filter((v) => UNTRUSTED.has(v.class)).map((v) => v.identifier));
  const reassigned = new Map<string, VariantKey>();
  for (const verdict of verdictList) {
    if (!verdict.recomputed) continue;
    if (verdict.class === 'mismatch') reassigned.set(verdict.identifier, verdict.recomputed.variant);
    if (verdict.class === 'multi_value' && verdict.recomputed.inExperiment) {
      reassigned.set(verdict.identifier, verdict.recomputed.variant);
    }
  }
  return { result: buildResult(verdictList, failShare), verdicts, excluded, reassigned };
}
