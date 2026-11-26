// Live known-answer test against a real Flagsmith instance.
//
// Usage:  source ../infra/flagsmith.env && node scripts/known-answer.ts [users] [seed]
//
// Runs two experiments through the official Node SDK:
//   aa       both variants convert at the same true rate (no real difference)
//   planted  the variant truly converts at twice the control's rate
// and prints how Flagsmith's pipeline did on each.

import { runKnownAnswer } from '../src/certify/knownAnswer.ts';
import { sdkTraffic } from '../src/certify/sdkTraffic.ts';
import { loadConfig } from '../src/config.ts';
import { FlagsmithAdmin } from '../src/flagsmith/admin.ts';
import { PgEventStore } from '../src/flagsmith/events.ts';

const users = Number(process.argv[2] ?? 600);
const seed = Number(process.argv[3] ?? 20261127);
const projectId = Number(process.env.FLAGSMITH_PROJECT_ID);
if (!Number.isInteger(projectId)) {
  console.error('FLAGSMITH_PROJECT_ID is not set. Run: source ../infra/flagsmith.env');
  process.exit(1);
}

const config = loadConfig();
const admin = new FlagsmithAdmin(config);
const store = new PgEventStore(config.databaseUrl);

const scenarios = [
  { label: 'aa', planted: { control: 0.1, buy_now: 0.1 } },
  { label: 'planted', planted: { control: 0.1, buy_now: 0.2 } },
];

try {
  for (const scenario of scenarios) {
    const run = await runKnownAnswer(
      { admin, store },
      {
        apiUrl: config.apiUrl,
        environmentKey: config.environmentKey,
        projectId,
        label: scenario.label,
        planted: scenario.planted,
        driver: sdkTraffic({
          users,
          planted: scenario.planted,
          seed,
          identifierPrefix: `ka_${scenario.label}_${Date.now().toString(36)}`,
        }),
      },
    );
    console.log(JSON.stringify({ scenario, ...run }, null, 2));
  }
} finally {
  await store.close();
}
