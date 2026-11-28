// Runs every check against one experiment and assembles the audit report.

import { assignmentCheck } from '../checks/assignment.ts';
import { certifiedAnalyses, certifiedCheck, exposedIdentities, verdictOf } from '../checks/certified.ts';
import { falseWinCheck } from '../checks/falsewin.ts';
import { guardrailCheck } from '../checks/guardrails.ts';
import { multiplicityCheck } from '../checks/multiplicity.ts';
import { srmCheck } from '../checks/srm.ts';
import { quarantineCheck } from '../checks/quarantine.ts';
import { fragilityCheck } from '../checks/fragility.ts';
import type { FlagsmithAdmin } from '../flagsmith/admin.ts';
import { maxRolloutSince, rolloutAt } from '../flagsmith/history.ts';
import type { RolloutChange } from '../flagsmith/history.ts';
import { mean } from '../stats/flagsmith.ts';
import { CONTROL } from '../types.ts';
import type {
  CheckResult,
  EventStore,
  ExperimentInfo,
  ExposureEvent,
  MetricInfo,
  MetricResult,
  ReportedResults,
  VariantKey,
  VariantResolver,
} from '../types.ts';
import { decideVerdict } from './verdict.ts';
import type { Verdict } from './verdict.ts';

export interface AuditReport {
  schema: 'notary-audit/1';
  generatedAt: string;
  experiment: {
    id: number;
    name: string;
    flag: string;
    status: ExperimentInfo['status'];
    environmentKey: string;
    startedAt: string | null;
    rolloutPercentage: number;
    /** The highest rollout since the experiment started. */
    maxRolloutPercentage: number;
    split: Record<VariantKey, number>;
    optionIds: Record<VariantKey, number>;
  };
  /** The metric the verdict is about: the first metric that is not a guardrail. */
  primaryMetric: { id: number; name: string; event: string } | null;
  /** What Flagsmith itself reports, as audited. */
  reported: { asOf: string | null; isFinal: boolean; metrics: MetricResult[] } | null;
  checks: CheckResult[];
  verdict: Verdict;
  /** Things the reader should know that are not check results. */
  notes: string[];
}

export interface AuditDeps {
  admin: FlagsmithAdmin;
  store: EventStore;
  /** Rollout changes recorded for the experiment, oldest first. */
  rolloutChanges: (experimentId: number) => Promise<RolloutChange[]>;
  /** Builds a resolver that evaluates the experiment at the given rollout percentage. */
  resolverFor: (experiment: ExperimentInfo, rolloutPercentage: number) => VariantResolver & { close(): Promise<void> };
  now?: () => Date;
}

export interface AuditOptions {
  environmentKey: string;
  experimentId: number;
  /**
   * How many times the results have been read with a view to stopping.
   * Flagsmith does not record this, so it has to be supplied.
   */
  looks: number;
  /** Ask Flagsmith to recompute its results first (allowed once per 5 minutes per experiment). */
  refresh: boolean;
  resultsTimeoutMs?: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Asks for fresh results and waits for them; reports honestly when Flagsmith refuses. */
async function freshResults(
  admin: FlagsmithAdmin,
  options: AuditOptions,
  notes: string[],
): Promise<ReportedResults | null> {
  const { environmentKey, experimentId } = options;
  const before = await admin.getReportedResults(environmentKey, experimentId);
  if (!options.refresh) return before;

  const outcome = await admin.refreshResults(environmentKey, experimentId);
  if (!outcome.accepted) {
    const wait = outcome.retryAfterSeconds === null ? '' : ` It can be refreshed again in ${outcome.retryAfterSeconds} seconds.`;
    notes.push(
      before?.asOf
        ? `Flagsmith refused a results refresh (one is allowed every 5 minutes), so this audit uses the results computed at ${before.asOf.toISOString()}.${wait}`
        : `Flagsmith refused a results refresh and has no earlier results.${wait}`,
    );
    return before;
  }
  const deadline = Date.now() + (options.resultsTimeoutMs ?? 30_000);
  while (Date.now() < deadline) {
    const after = await admin.getReportedResults(environmentKey, experimentId);
    if (after?.asOf && after.asOf.getTime() !== before?.asOf?.getTime()) return after;
    await sleep(1_000);
  }
  notes.push('Flagsmith accepted a results refresh but did not produce new results in time; this audit uses the previous ones.');
  return before;
}

/** Identities per variant as Flagsmith counts them: one reported variant each, quarantined ones left out. */
function exposureCounts(exposures: ExposureEvent[], start: Date, end: Date): Record<VariantKey, number> {
  const counts: Record<VariantKey, number> = {};
  for (const identity of exposedIdentities(exposures, start.getTime(), end.getTime()).values()) {
    counts[identity.variant] = (counts[identity.variant] ?? 0) + 1;
  }
  return counts;
}

function falseWinFor(
  metric: MetricInfo,
  result: MetricResult | undefined,
  treatments: VariantKey[],
  looks: number,
): CheckResult {
  const control = result?.arms[CONTROL];
  if (metric.aggregation !== 'occurrence' || !control || control.n === 0 || mean(control) <= 0) {
    return {
      id: 'falsewin',
      title: 'False-win rate',
      status: 'skipped',
      summary: 'The simulation covers yes/no metrics with a non-zero control rate; this metric is not one.',
      evidence: { aggregation: metric.aggregation },
    };
  }
  const arms = Object.values(result?.arms ?? {});
  const identitiesPerArm = Math.round(arms.reduce((total, arm) => total + arm.n, 0) / arms.length);
  return falseWinCheck({
    treatmentArms: treatments.length,
    identitiesPerArm,
    baseRate: mean(control),
    looks,
    lowerIsBetter: metric.lowerIsBetter,
  });
}

/**
 * A resolver that judges each identity against the rollout in effect when it
 * was first exposed. Someone enrolled at 100% stays a legitimate participant
 * after the rollout drops to 10%, and someone exposed after the drop is judged
 * against 10%. One underlying resolver is built per distinct percentage.
 */
function resolverByExposureTime(
  experiment: ExperimentInfo,
  exposures: ExposureEvent[],
  history: RolloutChange[],
  resolverFor: AuditDeps['resolverFor'],
): VariantResolver & { close(): Promise<void> } {
  const firstExposure = new Map<string, number>();
  for (const exposure of exposures) {
    const time = exposure.timestamp.getTime();
    const earliest = firstExposure.get(exposure.identifier);
    if (earliest === undefined || time < earliest) firstExposure.set(exposure.identifier, time);
  }
  const resolvers = new Map<number, ReturnType<AuditDeps['resolverFor']>>();
  return {
    resolve(identifier, traits) {
      const exposedAt = firstExposure.get(identifier);
      const percentage =
        exposedAt === undefined
          ? experiment.rolloutPercentage
          : rolloutAt(history, new Date(exposedAt), experiment.rolloutPercentage);
      let resolver = resolvers.get(percentage);
      if (!resolver) resolvers.set(percentage, (resolver = resolverFor(experiment, percentage)));
      return resolver.resolve(identifier, traits);
    },
    async close() {
      await Promise.all([...resolvers.values()].map((resolver) => resolver.close()));
    },
  };
}

export async function runAudit(deps: AuditDeps, options: AuditOptions): Promise<AuditReport> {
  const { admin, store } = deps;
  const { environmentKey, experimentId } = options;
  const now = deps.now ?? (() => new Date());
  const notes: string[] = [];

  const experiment = await admin.getExperiment(environmentKey, experimentId);
  const reported = await freshResults(admin, options, notes);
  const rolloutHistory = await deps.rolloutChanges(experimentId);
  const maxRollout = maxRolloutSince(rolloutHistory, experiment.startedAt, experiment.rolloutPercentage);
  if (maxRollout > experiment.rolloutPercentage) {
    notes.push(
      `The rollout was ${maxRollout}% earlier and is ${experiment.rolloutPercentage}% now; each identity's assignment is recomputed at the rollout in effect when it was first exposed.`,
    );
  }

  const primary = experiment.metrics.find((metric) => !metric.isGuardrail) ?? null;
  const base = {
    schema: 'notary-audit/1' as const,
    generatedAt: now().toISOString(),
    experiment: {
      id: experiment.id,
      name: experiment.name,
      flag: experiment.featureName,
      status: experiment.status,
      environmentKey,
      startedAt: experiment.startedAt?.toISOString() ?? null,
      rolloutPercentage: experiment.rolloutPercentage,
      maxRolloutPercentage: maxRollout,
      split: experiment.split,
      optionIds: experiment.optionIds,
    },
    primaryMetric: primary ? { id: primary.metricId, name: primary.name, event: primary.event } : null,
    reported: reported
      ? { asOf: reported.asOf?.toISOString() ?? null, isFinal: reported.isFinal, metrics: reported.metrics }
      : null,
  };

  // Nothing can be compared without a start time, Flagsmith's results and a metric to judge.
  if (!experiment.startedAt || !reported?.asOf || !primary) {
    const reason = !experiment.startedAt
      ? 'The experiment has not started.'
      : !primary
        ? 'The experiment has no metric other than guardrails.'
        : 'Flagsmith has not computed results for this experiment.';
    notes.push(reason);
    return { ...base, checks: [], verdict: decideVerdict([], []), notes };
  }
  // Completing an experiment removes its rollout, so assignments can no longer be recomputed.
  if (experiment.status === 'completed') {
    notes.push('The experiment is completed. Flagsmith removed its rollout, so assignments cannot be recomputed.');
    return { ...base, checks: [], verdict: decideVerdict([], []), notes };
  }

  // Use exactly the window Flagsmith's results cover, so numbers are comparable.
  const window = { from: experiment.startedAt, to: reported.asOf };
  const [exposures, conversions] = await Promise.all([
    store.exposures({ environmentKey, featureName: experiment.featureName, ...window }),
    store.conversions({ environmentKey, events: experiment.metrics.map((metric) => metric.event), ...window }),
  ]);

  const resolver = resolverByExposureTime(experiment, exposures, rolloutHistory, deps.resolverFor);
  let assignment;
  try {
    assignment = await assignmentCheck({ experiment, exposures, resolver });
  } finally {
    await resolver.close();
  }
  const analyses = certifiedAnalyses({
    experiment,
    exposures,
    conversions,
    excluded: assignment.excluded,
    reassigned: assignment.reassigned,
    windowEnd: reported.asOf,
  });

  const primaryResult = reported.metrics.find((metric) => metric.metricId === primary.metricId);
  const treatments = Object.keys(experiment.split).filter((variant) => variant !== CONTROL);
  const winners = treatments.filter((variant) => verdictOf(primaryResult?.inference[variant]) === 'winning');
  const checks: CheckResult[] = [
    assignment.result,
    certifiedCheck(reported, analyses, experiment),
    srmCheck(exposureCounts(exposures, window.from, window.to), experiment.split, reported.srmPValue),
    quarantineCheck({ primary, exposures, conversions, verdicts: assignment.verdicts, window }),
    primaryResult
      ? multiplicityCheck(primaryResult, primary)
      : { id: 'multiplicity', title: 'Multiple arms', status: 'skipped', summary: 'Flagsmith has no result for the primary metric.', evidence: {} },
    guardrailCheck(experiment, reported),
    falseWinFor(primary, primaryResult, treatments, options.looks),
    fragilityCheck(primary, primaryResult, winners),
  ];

  return { ...base, checks, verdict: decideVerdict(winners, checks), notes };
}
