// Certified results: Flagsmith's experiment results rebuilt from raw events
// with the identities Notary does not trust corrected, plus a check that
// compares them with what Flagsmith reported.
//
// The rebuild follows Flagsmith's results query rule for rule (release
// 2.295.2, api/experimentation/results_query.py and services.py), so with
// nothing excluded or reassigned it reproduces Flagsmith's own arms exactly.
//
// An identity whose reported variant disagrees with its assignment can be
// corrected in two ways, and a result is only certified if it survives both:
//   as assigned       - count it in the arm Flagsmith assigned it. Right when a
//                       bug misreported a real user. Identities that reported
//                       several variants, which Flagsmith drops, are also counted
//                       here in their assigned arm: dropping them can be a
//                       selection of its own (a bug that misreports users until
//                       their real variant loads quarantines the ones who return).
//   untrusted removed - leave it out. Right when the identity is fabricated.
// Removal alone is not enough for a bug: it throws away the misreported users
// but keeps their correctly reported twins, which is a selection in itself. On
// the demo store a false win survived removal and vanished when regrouped.

import { inferTreatment, armStatsFromValues, WIN_THRESHOLD } from '../stats/flagsmith.ts';
import type {
  ArmStats,
  CheckResult,
  ConversionEvent,
  ExperimentInfo,
  ExposureEvent,
  Inference,
  MetricInfo,
  MetricResult,
  ReportedResults,
  VariantKey,
} from '../types.ts';
import { CONTROL } from '../types.ts';

export interface CertifiedResultsInput {
  experiment: ExperimentInfo;
  exposures: ExposureEvent[];
  conversions: ConversionEvent[];
  exclude: Set<string>;
  /** Identities to count in this arm instead of the one they reported. */
  reassign?: Map<string, VariantKey>;
  /**
   * End of the results window. Flagsmith uses ended_at, or the refresh time
   * while running (tasks.py, compute_experiment_results), so pass the reported
   * results' asOf to compare like with like.
   */
  windowEnd?: Date;
}

interface ExposedIdentity {
  variant: VariantKey;
  firstExposure: number;
}

/** Flagsmith's window is [started_at, as_of): start inclusive, end exclusive. */
function inWindow(timestamp: Date, start: number, end: number): boolean {
  const t = timestamp.getTime();
  return t >= start && t < end;
}

/**
 * `exposures_cte`: one row per identifier with its variant and first exposure.
 * Null counts as '' (coalesce(value, '')); more than one distinct value means
 * quarantined, and quarantined identities are dropped from results
 * (`WHERE e.quarantined = 0`).
 */
export function exposedIdentities(
  exposures: ExposureEvent[],
  start: number,
  end: number,
  /** When given, receives each quarantined identity's first exposure time. */
  quarantined?: Map<string, number>,
): Map<string, ExposedIdentity> {
  const values = new Map<string, Set<VariantKey>>();
  const first = new Map<string, number>();
  for (const exposure of exposures) {
    if (!inWindow(exposure.timestamp, start, end)) continue;
    const id = exposure.identifier;
    const seen = values.get(id) ?? new Set<VariantKey>();
    seen.add(exposure.variant ?? '');
    values.set(id, seen);
    const t = exposure.timestamp.getTime();
    first.set(id, Math.min(first.get(id) ?? t, t));
  }
  const identities = new Map<string, ExposedIdentity>();
  for (const [id, seen] of values) {
    if (seen.size > 1) {
      quarantined?.set(id, first.get(id) as number);
      continue;
    }
    identities.set(id, { variant: [...seen][0] as VariantKey, firstExposure: first.get(id) as number });
  }
  return identities;
}

/**
 * `_MetricSlot.unit_select`: one value per identity from its conversions at
 * or after its first exposure. Non-numeric or missing values count as 0
 * (`float_or_zero`), and mean is 0 when nothing matched (`avg_if`).
 */
export function unitValue(metric: Pick<MetricInfo, 'aggregation'>, values: number[]): number {
  switch (metric.aggregation) {
    case 'occurrence':
      return values.length > 0 ? 1 : 0;
    case 'count':
      return values.length;
    case 'sum':
      return values.reduce((total, v) => total + v, 0);
    case 'mean':
      return values.length > 0 ? values.reduce((total, v) => total + v, 0) / values.length : 0;
  }
}

function numericOrZero(value: number | null): number {
  return value !== null && Number.isFinite(value) ? value : 0;
}

/** Per identity, the values of its attributed conversions for one metric event. */
function attributedValues(
  identities: Map<string, ExposedIdentity>,
  conversions: ConversionEvent[],
  event: string,
  start: number,
  end: number,
): Map<string, number[]> {
  const byIdentity = new Map<string, number[]>();
  for (const conversion of conversions) {
    if (conversion.event !== event || !inWindow(conversion.timestamp, start, end)) continue;
    const identity = identities.get(conversion.identifier);
    if (!identity || conversion.timestamp.getTime() < identity.firstExposure) continue;
    const list = byIdentity.get(conversion.identifier) ?? [];
    list.push(numericOrZero(conversion.value));
    byIdentity.set(conversion.identifier, list);
  }
  return byIdentity;
}

function metricArms(
  metric: MetricInfo,
  identities: Map<string, ExposedIdentity>,
  conversions: ConversionEvent[],
  start: number,
  end: number,
): Record<VariantKey, ArmStats> {
  const attributed = attributedValues(identities, conversions, metric.event, start, end);
  const unitsByVariant = new Map<VariantKey, number[]>();
  for (const [id, identity] of identities) {
    const units = unitsByVariant.get(identity.variant) ?? [];
    units.push(unitValue(metric, attributed.get(id) ?? []));
    unitsByVariant.set(identity.variant, units);
  }
  // Like the SQL GROUP BY, only variants with at least one identity get an arm.
  const arms: Record<VariantKey, ArmStats> = {};
  for (const [variant, units] of unitsByVariant) arms[variant] = armStatsFromValues(units);
  return arms;
}

/** `_metric_inference`: every non-control arm against control. */
function metricInference(metric: MetricInfo, arms: Record<VariantKey, ArmStats>): Record<VariantKey, Inference | null> {
  const inference: Record<VariantKey, Inference | null> = {};
  for (const [variant, arm] of Object.entries(arms)) {
    if (variant !== CONTROL) inference[variant] = inferTreatment(metric, arms[CONTROL], arm);
  }
  return inference;
}

export function certifiedResults(input: CertifiedResultsInput): MetricResult[] {
  const { experiment, conversions, exclude } = input;
  if (!experiment.startedAt) return [];
  const start = experiment.startedAt.getTime();
  const end = (input.windowEnd ?? experiment.endedAt ?? new Date()).getTime();
  const quarantined = new Map<string, number>();
  const identities = exposedIdentities(input.exposures, start, end, quarantined);
  for (const id of exclude) identities.delete(id);
  for (const [id, variant] of input.reassign ?? []) {
    const identity = identities.get(id);
    if (identity) identity.variant = variant;
    // A quarantined identity Flagsmith dropped is brought back, in its assigned arm.
    else if (quarantined.has(id) && !exclude.has(id)) {
      identities.set(id, { variant, firstExposure: quarantined.get(id) as number });
    }
  }
  return experiment.metrics.map((metric) => {
    const arms = metricArms(metric, identities, conversions, start, end);
    return { metricId: metric.metricId, arms, inference: metricInference(metric, arms) };
  });
}

/** The two corrected rebuilds of an experiment's results; see the note at the top of this file. */
export interface CertifiedAnalyses {
  asAssigned: MetricResult[];
  untrustedRemoved: MetricResult[];
}

/**
 * Builds both corrected rebuilds from the assignment check's output.
 * `excluded` is every untrusted identity; `reassigned` maps the mismatched
 * ones to the variant Flagsmith assigned them. An untrusted identity with no
 * known assignment (for example one outside the rollout) is left out of both.
 */
export function certifiedAnalyses(
  input: Omit<CertifiedResultsInput, 'exclude' | 'reassign'> & {
    excluded: Set<string>;
    reassigned: Map<string, VariantKey>;
  },
): CertifiedAnalyses {
  const { excluded, reassigned, ...base } = input;
  const withoutAssignment = new Set([...excluded].filter((id) => !reassigned.has(id)));
  return {
    asAssigned: certifiedResults({ ...base, exclude: withoutAssignment, reassign: reassigned }),
    untrustedRemoved: certifiedResults({ ...base, exclude: excluded }),
  };
}

// ---------------------------------------------------------------------------
// Comparing certified with reported results

type Verdict = 'winning' | 'losing' | 'inconclusive' | 'collecting data';

/** The banner Flagsmith shows for one arm: >95% winning, <5% losing, no inference while collecting. */
export function verdictOf(inference: Inference | null | undefined): Verdict {
  if (!inference) return 'collecting data';
  if (inference.chanceToWin > WIN_THRESHOLD) return 'winning';
  // Mirrored rather than `< 1 - WIN_THRESHOLD`, which is 0.05000000000000004 in floating point.
  if (1 - inference.chanceToWin > WIN_THRESHOLD) return 'losing';
  return 'inconclusive';
}

interface ArmSide {
  n: number;
  lift: number | null;
  chanceToWin: number | null;
  verdict: Verdict;
}

interface ArmComparison {
  metricId: number;
  metric: string;
  variant: VariantKey;
  reported: ArmSide;
  asAssigned: ArmSide;
  untrustedRemoved: ArmSide;
  /** True when either corrected analysis gives a different verdict than Flagsmith reported. */
  verdictChanged: boolean;
}

function side(result: MetricResult | undefined, variant: VariantKey): ArmSide {
  const inference = result?.inference[variant];
  return {
    n: result?.arms[variant]?.n ?? 0,
    lift: inference?.lift ?? null,
    chanceToWin: inference?.chanceToWin ?? null,
    verdict: verdictOf(inference),
  };
}

function sameArms(a: Record<VariantKey, ArmStats>, b: Record<VariantKey, ArmStats>): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    const x = a[key];
    const y = b[key];
    if (!x || !y || x.n !== y.n || x.sum !== y.sum || x.sumSquares !== y.sumSquares) return false;
  }
  return true;
}

function compareMetric(
  metric: MetricInfo,
  reported: MetricResult | undefined,
  asAssigned: MetricResult | undefined,
  untrustedRemoved: MetricResult | undefined,
): ArmComparison[] {
  const variants = new Set(
    [reported, asAssigned, untrustedRemoved].flatMap((result) => Object.keys(result?.inference ?? {})),
  );
  return [...variants].map((variant) => {
    const r = side(reported, variant);
    const a = side(asAssigned, variant);
    const u = side(untrustedRemoved, variant);
    return {
      metricId: metric.metricId,
      metric: metric.name,
      variant,
      reported: r,
      asAssigned: a,
      untrustedRemoved: u,
      verdictChanged: r.verdict !== a.verdict || r.verdict !== u.verdict,
    };
  });
}

function chance(value: number | null): string {
  return value === null ? 'no result' : `${(value * 100).toFixed(1)}%`;
}

function flipSentence(c: ArmComparison): string {
  const corrections: string[] = [];
  if (c.asAssigned.verdict !== c.reported.verdict) {
    corrections.push(
      `${chance(c.asAssigned.chanceToWin)} (${c.asAssigned.verdict}) when every identity is counted in the variant Flagsmith assigned it`,
    );
  }
  if (c.untrustedRemoved.verdict !== c.reported.verdict) {
    corrections.push(
      `${chance(c.untrustedRemoved.chanceToWin)} (${c.untrustedRemoved.verdict}) when untrusted identities are left out`,
    );
  }
  return (
    `"${c.variant}" on ${c.metric}: Flagsmith reports ${chance(c.reported.chanceToWin)} chance to win (${c.reported.verdict}), ` +
    `but it is ${corrections.join(', and ')}.`
  );
}

export function certifiedCheck(
  reported: ReportedResults,
  analyses: CertifiedAnalyses,
  experiment: ExperimentInfo,
): CheckResult {
  const comparisons: ArmComparison[] = [];
  let numbersDiffer = false;
  for (const metric of experiment.metrics) {
    const find = (results: MetricResult[]) => results.find((m) => m.metricId === metric.metricId);
    const theirs = find(reported.metrics);
    const asAssigned = find(analyses.asAssigned);
    const untrustedRemoved = find(analyses.untrustedRemoved);
    if (!asAssigned && !untrustedRemoved) continue;
    comparisons.push(...compareMetric(metric, theirs, asAssigned, untrustedRemoved));
    for (const mine of [asAssigned, untrustedRemoved]) {
      if (!theirs || !mine || !sameArms(theirs.arms, mine.arms)) numbersDiffer = true;
    }
  }
  const flips = comparisons.filter((c) => c.verdictChanged);
  const status = flips.length > 0 ? 'fail' : numbersDiffer ? 'warn' : 'pass';
  const summary =
    flips.length > 0
      ? flips.map(flipSentence).join(' ')
      : numbersDiffer
        ? 'Correcting the untrusted identities changes the numbers but not any verdict.'
        : 'Certified results are identical to what Flagsmith reports.';
  return {
    id: 'certified',
    title: 'Result holds once untrusted identities are corrected',
    status,
    summary,
    evidence: { comparisons, verdictFlips: flips.length },
  };
}
