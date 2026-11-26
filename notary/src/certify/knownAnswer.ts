// Runs one known-answer test end to end against a real Flagsmith instance:
// stand up a throwaway experiment, send traffic whose true behaviour is known,
// wait for the events to land, ask Flagsmith for its results, and grade them.

import type { FlagsmithAdmin } from '../flagsmith/admin.ts';
import { CONTROL } from '../types.ts';
import type { CheckResult, EventStore, ReportedResults, VariantKey } from '../types.ts';
import { evaluateKnownAnswer } from './evaluate.ts';
import { ledgerTotals } from './ledger.ts';
import type { ArmTotals } from './ledger.ts';
import type { TrafficDriver } from './sdkTraffic.ts';

export interface KnownAnswerOptions {
  apiUrl: string;
  environmentKey: string;
  projectId: number;
  /** Short name used in the throwaway flag and experiment, e.g. "aa" or "planted". */
  label: string;
  /** True conversion rate per variant. Must include "control". */
  planted: Record<VariantKey, number>;
  driver: TrafficDriver;
  /** How long to wait for sent events to appear in the store before asking for results. */
  deliveryTimeoutMs?: number;
  resultsTimeoutMs?: number;
}

export interface KnownAnswerRun {
  experimentId: number;
  flagName: string;
  eventName: string;
  sent: Record<VariantKey, ArmTotals>;
  checks: CheckResult[];
  timings: { trafficMs: number; deliveryWaitMs: number; resultsWaitMs: number };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls until `ready` returns true or the time runs out. Returns how long it waited. */
async function waitFor(ready: () => Promise<boolean>, timeoutMs: number, intervalMs: number): Promise<number> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await ready()) break;
    await sleep(intervalMs);
  }
  return Date.now() - started;
}

/** Percentage each variation gets in an even split; control takes the rest, including any rounding remainder. */
export function evenShare(treatments: VariantKey[]): number {
  return Math.floor((100 / (treatments.length + 1)) * 100) / 100;
}

export async function runKnownAnswer(
  deps: { admin: FlagsmithAdmin; store: EventStore },
  options: KnownAnswerOptions,
): Promise<KnownAnswerRun> {
  const { admin, store } = deps;
  const { environmentKey, planted } = options;
  if (planted[CONTROL] === undefined) throw new Error('The planted rates must include "control".');
  const treatments = Object.keys(planted).filter((variant) => variant !== CONTROL);
  if (treatments.length === 0) throw new Error('The planted rates need at least one variant besides control.');

  // 1. A throwaway experiment whose only traffic will be ours.
  const runId = Date.now().toString(36);
  const flagName = `notary_ka_${options.label}_${runId}`;
  const eventName = `notary_ka_conversion_${runId}`;
  const flag = await admin.createMultivariateFlag(options.projectId, flagName);
  const share = evenShare(treatments);
  const allocations: Record<number, number> = {};
  for (const variant of treatments) {
    const option = await admin.addVariation(options.projectId, flag.id, variant);
    allocations[option.id] = share;
  }
  const metric = await admin.createMetric(environmentKey, {
    name: `Notary known-answer ${options.label} ${runId}`,
    event: eventName,
    aggregation: 'occurrence',
    direction: 'up',
  });
  const created = await admin.createExperiment(environmentKey, {
    featureId: flag.id,
    name: `Notary known-answer ${options.label} ${runId}`,
    hypothesis: `Known-answer test. Planted conversion rates: ${JSON.stringify(planted)}.`,
    metrics: [{ metricId: metric.id, expectedDirection: 'increase' }],
    rolloutPercentage: 100,
    allocations,
  });
  await admin.startExperiment(environmentKey, created.id);
  const experiment = await admin.getExperiment(environmentKey, created.id);
  const metricInfo = experiment.metrics[0]!;

  // 2. Traffic with a known truth.
  const trafficStarted = Date.now();
  const ledger = await options.driver({ apiUrl: options.apiUrl, environmentKey, flagName, eventName });
  const trafficMs = Date.now() - trafficStarted;
  const converters = ledger.users.filter((user) => user.converted).length;

  // 3. Wait for the events to land before asking for results: Flagsmith allows
  //    one results refresh per experiment every 5 minutes, so asking too early
  //    would freeze an incomplete answer.
  const readExposures = () => store.exposures({ environmentKey, featureName: flagName });
  const readConversions = () => store.conversions({ environmentKey, events: [eventName] });
  const deliveryWaitMs = await waitFor(
    async () => {
      const [exposures, conversions] = await Promise.all([readExposures(), readConversions()]);
      return exposures.length >= ledger.users.length && conversions.length >= converters;
    },
    options.deliveryTimeoutMs ?? 15_000,
    500,
  );

  // 4. Flagsmith's own answer.
  await admin.refreshResults(environmentKey, created.id);
  let reported: ReportedResults | null = null;
  const resultsWaitMs = await waitFor(
    async () => {
      reported = await admin.getReportedResults(environmentKey, created.id);
      return reported !== null;
    },
    options.resultsTimeoutMs ?? 30_000,
    1_000,
  );

  // 5. Grade it.
  const [exposures, conversions] = await Promise.all([readExposures(), readConversions()]);
  const checks = evaluateKnownAnswer({ planted, ledger, metric: metricInfo, exposures, conversions, reported });

  return {
    experimentId: created.id,
    flagName,
    eventName,
    sent: ledgerTotals(ledger),
    checks,
    timings: { trafficMs, deliveryWaitMs, resultsWaitMs },
  };
}
