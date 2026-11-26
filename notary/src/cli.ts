#!/usr/bin/env node
// Notary's command line.
//
//   notary audit <experiment id> [--looks N] [--no-refresh] [--out report.json] [--json]
//   notary approve <report.json> --variant <key> --by <name> [--accept id,id] [--out certificate.json]
//   notary ship <certificate.json> --report <report.json>
//
// Exit codes for `audit`: 0 certifiable, 1 blocked, 2 no winner. Any command
// exits 3 on an error.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { renderReport } from './audit/render.ts';
import { runAudit } from './audit/run.ts';
import type { AuditReport } from './audit/run.ts';
import { loadConfig } from './config.ts';
import { FlagsmithAdmin } from './flagsmith/admin.ts';
import { EngineResolver } from './flagsmith/engine.ts';
import { PgEventStore } from './flagsmith/events.ts';
import { PgRolloutHistory } from './flagsmith/history.ts';
import { approve, parseCertificate, parseReport } from './gate/certificate.ts';
import { ship } from './gate/ship.ts';

const USAGE = `Usage:
  notary audit <experiment id> [--looks N] [--no-refresh] [--out report.json] [--json]
  notary approve <report.json> --variant <key> --by <name> [--accept id,id] [--out certificate.json]
  notary ship <certificate.json> --report <report.json>`;

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function audit(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      looks: { type: 'string', default: '1' },
      'no-refresh': { type: 'boolean', default: false },
      out: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });
  const experimentId = Number(positionals[0]);
  const looks = Number(values.looks);
  if (!Number.isInteger(experimentId) || !Number.isInteger(looks) || looks < 1) throw new Error(USAGE);

  const config = loadConfig();
  const admin = new FlagsmithAdmin(config);
  const store = new PgEventStore(config.databaseUrl);
  const history = new PgRolloutHistory(config.databaseUrl);
  let report: AuditReport;
  try {
    report = await runAudit(
      {
        admin,
        store,
        rolloutChanges: (id) => history.changes(id),
        resolverFor: (experiment, rolloutPercentage) =>
          new EngineResolver({
            apiUrl: config.apiUrl,
            serverKey: config.serverKey,
            featureName: experiment.featureName,
            experimentId: experiment.id,
            rolloutPercentage,
          }),
      },
      { environmentKey: config.environmentKey, experimentId, looks, refresh: !values['no-refresh'] },
    );
  } finally {
    await store.close();
    await history.close();
  }

  if (values.out) writeJson(values.out, report);
  console.log(values.json ? JSON.stringify(report, null, 2) : renderReport(report));
  if (values.out && !values.json) console.log(`\nReport written to ${values.out}`);
  return { certifiable: 0, blocked: 1, no_winner: 2 }[report.verdict.decision];
}

/** An approval has to come from a person, so it is only taken from an interactive terminal. */
async function confirmAtTerminal(report: AuditReport, variant: string, approvedBy: string): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('An approval has to be typed by a person at a terminal; it cannot be piped or scripted.');
  }
  console.log(renderReport(report));
  console.log(
    `\n${approvedBy}, you are approving the rollout of "${variant}" to every user of flag ${report.experiment.flag}.` +
      '\nThis completes the experiment and cannot be undone.',
  );
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const typed = await terminal.question(`Type the variant key (${variant}) to approve: `);
  terminal.close();
  if (typed.trim() !== variant) throw new Error('Not approved: the variant key did not match.');
}

async function approveCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      variant: { type: 'string' },
      by: { type: 'string' },
      accept: { type: 'string', default: '' },
      out: { type: 'string' },
    },
  });
  const reportPath = positionals[0];
  if (!reportPath || !values.variant || !values.by) throw new Error(USAGE);
  const report = parseReport(readJson(reportPath));
  const approval = {
    approvedBy: values.by,
    variant: values.variant,
    acceptWarnings: values.accept.split(',').map((id) => id.trim()).filter(Boolean),
  };
  // Check the approval is possible before asking the person to confirm it.
  approve(report, approval);
  await confirmAtTerminal(report, values.variant, values.by);
  const certificate = approve(report, approval);
  const out = values.out ?? reportPath.replace(/\.json$/, '') + '.certificate.json';
  writeJson(out, certificate);
  console.log(`Approved. Certificate written to ${out}`);
  return 0;
}

async function shipCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { report: { type: 'string' } },
  });
  const certificatePath = positionals[0];
  if (!certificatePath || !values.report) throw new Error(USAGE);
  const config = loadConfig();
  const outcome = await ship(
    new FlagsmithAdmin(config),
    parseCertificate(readJson(certificatePath)),
    parseReport(readJson(values.report)),
  );
  console.log(
    `Shipped. Experiment ${outcome.experimentId} is ${outcome.status}; the flag now serves "${outcome.variant}" to everyone.`,
  );
  return 0;
}

const commands: Record<string, (args: string[]) => Promise<number>> = {
  audit,
  approve: approveCommand,
  ship: shipCommand,
};

const [command, ...rest] = process.argv.slice(2);
const run = command ? commands[command] : undefined;
if (!run) {
  console.error(USAGE);
  process.exit(3);
}
try {
  process.exit(await run(rest));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(3);
}
