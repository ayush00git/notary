// Live test of the whole gate on a throwaway experiment that this script creates:
// a planted real effect, an audit, an approval, the ship call, and the refusals.
//
// Usage:  source ../infra/flagsmith.env && node scripts/verify-gate.ts [users]
//
// The approval here is made by the script itself. That is only acceptable
// because the experiment is its own throwaway; the `notary approve` command
// takes approvals from a person at a terminal.

import { Flag, Flagsmith } from '@flagsmith/nodejs';
import { runAudit } from '../src/audit/run.ts';
import { runKnownAnswer } from '../src/certify/knownAnswer.ts';
import { sdkTraffic } from '../src/certify/sdkTraffic.ts';
import { loadConfig } from '../src/config.ts';
import { FlagsmithAdmin } from '../src/flagsmith/admin.ts';
import { EngineResolver } from '../src/flagsmith/engine.ts';
import { PgEventStore } from '../src/flagsmith/events.ts';
import { PgRolloutHistory } from '../src/flagsmith/history.ts';
import { approve } from '../src/gate/certificate.ts';
import { ship } from '../src/gate/ship.ts';

const users = Number(process.argv[2] ?? 800);
const projectId = Number(process.env.FLAGSMITH_PROJECT_ID);
const config = loadConfig();
const admin = new FlagsmithAdmin(config);
const store = new PgEventStore(config.databaseUrl);
const history = new PgRolloutHistory(config.databaseUrl);
const planted = { control: 0.1, buy_now: 0.2 };

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** Runs something that is expected to be refused and returns the refusal. */
async function refusal(action: () => unknown): Promise<string> {
  try {
    await action();
    return 'NOT REFUSED';
  } catch (error) {
    return message(error);
  }
}

/** What 100 identities that never took part are served for the flag. */
async function servedTo100(flagName: string): Promise<Record<string, number>> {
  const client = new Flagsmith({ environmentKey: config.serverKey, apiUrl: `${config.apiUrl}/api/v1/`, enableLocalEvaluation: true });
  const served: Record<string, number> = {};
  for (let i = 0; i < 100; i++) {
    const flag = (await client.getIdentityFlags(`gate_probe_${i}`)).getFlag(flagName);
    const value = flag instanceof Flag ? String(flag.value) : 'flag missing';
    served[value] = (served[value] ?? 0) + 1;
  }
  await client.close();
  return served;
}

try {
  const run = await runKnownAnswer(
    { admin, store },
    {
      apiUrl: config.apiUrl,
      environmentKey: config.environmentKey,
      projectId,
      label: 'gate',
      planted,
      driver: sdkTraffic({ users, planted, seed: 11, identifierPrefix: `gate_${Date.now().toString(36)}` }),
    },
  );

  const report = await runAudit(
    {
      admin,
      store,
      rolloutChanges: (id) => history.changes(id),
      resolverFor: (experiment, rolloutPercentage) =>
        new EngineResolver({ ...config, featureName: experiment.featureName, experimentId: experiment.id, rolloutPercentage }),
    },
    // The known-answer run has just refreshed the results; a second refresh would be refused.
    { environmentKey: config.environmentKey, experimentId: run.experimentId, looks: 1, refresh: false },
  );

  const servedBefore = await servedTo100(run.flagName);
  const approval = { approvedBy: 'verify-gate script', variant: 'buy_now', acceptWarnings: report.verdict.warnings };
  const wrongVariant = await refusal(() => approve(report, { ...approval, variant: 'control' }));

  const steps: Record<string, unknown> = {
    experimentId: run.experimentId,
    flag: run.flagName,
    sent: run.sent,
    audit: { decision: report.verdict.decision, winners: report.verdict.winners, checks: report.checks.map((c) => `${c.id}:${c.status}`) },
    servedBeforeShip: servedBefore,
    approveWrongVariant: wrongVariant,
  };

  if (report.verdict.decision === 'certifiable') {
    const certificate = approve(report, approval);
    const tampered = structuredClone(report);
    tampered.verdict.winners = ['buy_now', 'edited'];
    steps.shipWithEditedReport = await refusal(() => ship(admin, certificate, tampered));
    steps.stateAfterRefusal = await admin.getExperimentState(config.environmentKey, run.experimentId);
    steps.ship = await ship(admin, certificate, report);
    steps.servedAfterShip = await servedTo100(run.flagName);
    steps.shipAgain = await refusal(() => ship(admin, certificate, report));
  } else {
    steps.note = 'The audit was not certifiable, so nothing was approved or shipped.';
  }
  console.log(JSON.stringify(steps, null, 2));
} finally {
  await store.close();
  await history.close();
}
