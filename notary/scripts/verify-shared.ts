// Live check of the shared Flagsmith layer against a real experiment.
//
// Usage:  source ../infra/flagsmith.env && node scripts/verify-shared.ts <experiment id>
//
// Prints what the admin client, the event store and the engine resolver return,
// so the numbers can be compared with Flagsmith's dashboard by eye.

import { loadConfig } from '../src/config.ts';
import { FlagsmithAdmin } from '../src/flagsmith/admin.ts';
import { EngineResolver } from '../src/flagsmith/engine.ts';
import { PgEventStore } from '../src/flagsmith/events.ts';

const experimentId = Number(process.argv[2]);
if (!Number.isInteger(experimentId)) {
  console.error('Usage: node scripts/verify-shared.ts <experiment id>');
  process.exit(1);
}

const config = loadConfig();
const admin = new FlagsmithAdmin(config);
const store = new PgEventStore(config.databaseUrl);

const experiment = await admin.getExperiment(config.environmentKey, experimentId);
const reported = await admin.getReportedResults(config.environmentKey, experimentId);
const window = { from: experiment.startedAt ?? undefined, to: experiment.endedAt ?? undefined };
const exposures = await store.exposures({
  environmentKey: config.environmentKey,
  featureName: experiment.featureName,
  ...window,
});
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
let agree = 0;
const disagreements: { identifier: string; reported: string | null; recomputed: string }[] = [];
for (const exposure of exposures) {
  const assignment = await resolver.resolve(exposure.identifier, exposure.traits);
  if (assignment.variant === exposure.variant) agree += 1;
  else if (disagreements.length < 3) {
    disagreements.push({ identifier: exposure.identifier, reported: exposure.variant, recomputed: assignment.variant });
  }
}

console.log(
  JSON.stringify(
    {
      experiment: {
        id: experiment.id,
        status: experiment.status,
        flag: experiment.featureName,
        rolloutPercentage: experiment.rolloutPercentage,
        split: experiment.split,
        metrics: experiment.metrics.map((m) => ({ id: m.metricId, event: m.event, aggregation: m.aggregation })),
      },
      reported: reported && {
        asOf: reported.asOf,
        srmPValue: reported.srmPValue,
        arms: reported.metrics[0]?.arms,
        inference: reported.metrics[0]?.inference,
      },
      stored: { exposureRows: exposures.length, conversionRows: conversions.length },
      recompute: { agree, disagree: exposures.length - agree, sample: disagreements },
    },
    null,
    2,
  ),
);

await resolver.close();
await store.close();
