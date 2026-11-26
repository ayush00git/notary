// Certified results: Flagsmith's experiment results rebuilt from raw events,
// minus the identities Notary does not trust, plus a check that compares them
// with what Flagsmith reported.
//
// The rebuild follows Flagsmith's results query rule for rule (release
// 2.295.2, api/experimentation/results_query.py and services.py), so with an
// empty exclude set it reproduces Flagsmith's own arms exactly.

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
    if (seen.size > 1) continue;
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
  const identities = exposedIdentities(input.exposures, start, end);
  for (const id of exclude) identities.delete(id);
  return experiment.metrics.map((metric) => {
    const arms = metricArms(metric, identities, conversions, start, end);
    return { metricId: metric.metricId, arms, inference: metricInference(metric, arms) };
  });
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

interface ArmComparison {
  metricId: number;
  metric: string;
  variant: VariantKey;
  reported: { n: number; lift: number | null; chanceToWin: number | null; verdict: Verdict };
  certified: { n: number; lift: number | null; chanceToWin: number | null; verdict: Verdict };
  verdictChanged: boolean;
}

function side(arm: ArmStats | undefined, inference: Inference | null | undefined) {
  return {
    n: arm?.n ?? 0,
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

function compareMetric(metric: MetricInfo, reported: MetricResult | undefined, certified: MetricResult): ArmComparison[] {
  const variants = new Set([...Object.keys(reported?.inference ?? {}), ...Object.keys(certified.inference)]);
  return [...variants].map((variant) => {
    const r = side(reported?.arms[variant], reported?.inference[variant]);
    const c = side(certified.arms[variant], certified.inference[variant]);
    return { metricId: metric.metricId, metric: metric.name, variant, reported: r, certified: c, verdictChanged: r.verdict !== c.verdict };
  });
}

function chance(value: number | null): string {
  return value === null ? 'no result' : `${(value * 100).toFixed(1)}%`;
}

function flipSentence(c: ArmComparison): string {
  return (
    `"${c.variant}" on ${c.metric}: Flagsmith reports ${chance(c.reported.chanceToWin)} chance to win (${c.reported.verdict}), ` +
    `but only ${chance(c.certified.chanceToWin)} (${c.certified.verdict}) once untrusted identities are removed.`
  );
}

export function certifiedCheck(reported: ReportedResults, certified: MetricResult[], experiment: ExperimentInfo): CheckResult {
  const comparisons: ArmComparison[] = [];
  let numbersDiffer = false;
  for (const metric of experiment.metrics) {
    const mine = certified.find((m) => m.metricId === metric.metricId);
    if (!mine) continue;
    const theirs = reported.metrics.find((m) => m.metricId === metric.metricId);
    comparisons.push(...compareMetric(metric, theirs, mine));
    if (!theirs || !sameArms(theirs.arms, mine.arms)) numbersDiffer = true;
  }
  const flips = comparisons.filter((c) => c.verdictChanged);
  const status = flips.length > 0 ? 'fail' : numbersDiffer ? 'warn' : 'pass';
  const summary =
    flips.length > 0
      ? flips.map(flipSentence).join(' ')
      : numbersDiffer
        ? 'Removing untrusted identities changes the numbers but not any verdict.'
        : 'Certified results are identical to what Flagsmith reports.';
  return {
    id: 'certified',
    title: 'Result holds without untrusted identities',
    status,
    summary,
    evidence: { comparisons, verdictFlips: flips.length },
  };
}
