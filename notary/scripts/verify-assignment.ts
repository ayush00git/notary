// Live run of the assignment check and the certified results against a real
// experiment. Read-only: it changes nothing in Flagsmith.
//
// Usage:  source ../infra/flagsmith.env && node scripts/verify-assignment.ts <experiment id>
//
// Prints a JSON summary: identity classes, Flagsmith's reported arms, the
// rebuilt arms with nothing corrected (these must equal the reported ones),
// and the two corrected rebuilds: every identity counted where Flagsmith
// assigned it, and untrusted identities left out.

import { assignmentCheck } from '../src/checks/assignment.ts';
import { certifiedAnalyses, certifiedCheck, certifiedResults } from '../src/checks/certified.ts';
import { loadConfig } from '../src/config.ts';
import { FlagsmithAdmin } from '../src/flagsmith/admin.ts';
import { EngineResolver } from '../src/flagsmith/engine.ts';
import { PgEventStore } from '../src/flagsmith/events.ts';

const experimentId = Number(process.argv[2]);
if (!Number.isInteger(experimentId)) {
  console.error('Usage: node scripts/verify-assignment.ts <experiment id>');
  process.exit(1);
}

const config = loadConfig();
const admin = new FlagsmithAdmin(config);
const store = new PgEventStore(config.databaseUrl);

const experiment = await admin.getExperiment(config.environmentKey, experimentId);
const reported = await admin.getReportedResults(config.environmentKey, experimentId);
// Flagsmith's results cover [started_at, as_of); use the same end so the numbers are comparable.
const windowEnd = reported?.asOf ?? experiment.endedAt ?? new Date();
const window = { from: experiment.startedAt ?? undefined, to: windowEnd };

const exposures = await store.exposures({ environmentKey: config.environmentKey, featureName: experiment.featureName, ...window });
const conversions = await store.conversions({
  environmentKey: config.environmentKey,
  events: experiment.metrics.map((m) => m.event),
  ...window,
});

const resolver = new EngineResolver({
  ...config,
  featureName: experiment.featureName,
  experimentId: experiment.id,
  rolloutPercentage: process.env.NOTARY_ROLLOUT ? Number(process.env.NOTARY_ROLLOUT) : undefined,
});
const assignment = await assignmentCheck({ experiment, exposures, resolver });
await resolver.close();
await store.close();

const unfiltered = certifiedResults({ experiment, exposures, conversions, exclude: new Set(), windowEnd });
const analyses = certifiedAnalyses({
  experiment,
  exposures,
  conversions,
  excluded: assignment.excluded,
  reassigned: assignment.reassigned,
  windowEnd,
});

console.log(
  JSON.stringify(
    {
      experiment: { id: experiment.id, flag: experiment.featureName, status: experiment.status, windowEnd },
      assignment: assignment.result,
      reportedArms: reported?.metrics.map((m) => ({ metricId: m.metricId, arms: m.arms })) ?? null,
      unfilteredArms: unfiltered.map((m) => ({ metricId: m.metricId, arms: m.arms })),
      asAssigned: analyses.asAssigned.map((m) => ({ metricId: m.metricId, arms: m.arms, inference: m.inference })),
      untrustedRemoved: analyses.untrustedRemoved.map((m) => ({ metricId: m.metricId, arms: m.arms, inference: m.inference })),
      certifiedCheck: reported ? certifiedCheck(reported, analyses, experiment) : null,
    },
    null,
    2,
  ),
);
