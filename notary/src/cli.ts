#!/usr/bin/env node
// Notary's command line.
//
//   notary audit <experiment id> [--looks N] [--no-refresh] [--out report.json] [--json]
//   notary approve <report.json> --variant <key> --by <name> [--accept id,id] [--out certificate.json]
//   notary ship <certificate.json> --report <report.json>
//   notary guard <experiment id> --contain-to <percent> [--looks N] [--no-refresh] [--out report.json]
//   notary diagnose <report.json> --repo <directory> [--out <path prefix>] [--branch <name>]
//
// Exit codes for `audit` and `guard`: 0 certifiable, 1 blocked, 2 no winner.
// Any command exits 3 on an error.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { diagnose } from './agent/diagnose.ts';
import { applyEdits } from './agent/edits.ts';
import { contain } from './agent/guard.ts';
import { buildPatch } from './agent/patch.ts';
import { Repo } from './agent/repo.ts';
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
  notary ship <certificate.json> --report <report.json>
  notary guard <experiment id> --contain-to <percent> [--looks N] [--no-refresh] [--out report.json]
  notary diagnose <report.json> --repo <directory> [--out <path prefix>] [--branch <name>]`;

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

const EXIT_CODE = { certifiable: 0, blocked: 1, no_winner: 2 } as const;

/** Runs one audit against the configured Flagsmith and closes its connections afterwards. */
async function auditExperiment(
  admin: FlagsmithAdmin,
  options: { experimentId: number; looks: number; refresh: boolean },
): Promise<AuditReport> {
  const config = loadConfig();
  const store = new PgEventStore(config.databaseUrl);
  const history = new PgRolloutHistory(config.databaseUrl);
  try {
    return await runAudit(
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
      { environmentKey: config.environmentKey, ...options },
    );
  } finally {
    await store.close();
    await history.close();
  }
}

const AUDIT_OPTIONS = {
  looks: { type: 'string', default: '1' },
  'no-refresh': { type: 'boolean', default: false },
  out: { type: 'string' },
} as const;

function auditArguments(positionals: string[], looksValue: string): { experimentId: number; looks: number } {
  const experimentId = Number(positionals[0]);
  const looks = Number(looksValue);
  if (!Number.isInteger(experimentId) || !Number.isInteger(looks) || looks < 1) throw new Error(USAGE);
  return { experimentId, looks };
}

async function audit(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { ...AUDIT_OPTIONS, json: { type: 'boolean', default: false } },
  });
  const report = await auditExperiment(new FlagsmithAdmin(loadConfig()), {
    ...auditArguments(positionals, values.looks),
    refresh: !values['no-refresh'],
  });

  if (values.out) writeJson(values.out, report);
  console.log(values.json ? JSON.stringify(report, null, 2) : renderReport(report));
  if (values.out && !values.json) console.log(`\nReport written to ${values.out}`);
  return EXIT_CODE[report.verdict.decision];
}

/** Audits, and if a check failed lowers the rollout to the limit a person chose. */
async function guard(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { ...AUDIT_OPTIONS, 'contain-to': { type: 'string' } },
  });
  const containTo = Number(values['contain-to']);
  if (values['contain-to'] === undefined || Number.isNaN(containTo)) throw new Error(USAGE);

  const admin = new FlagsmithAdmin(loadConfig());
  const report = await auditExperiment(admin, {
    ...auditArguments(positionals, values.looks),
    refresh: !values['no-refresh'],
  });
  if (values.out) writeJson(values.out, report);
  console.log(renderReport(report));

  const { decision, rolloutAfter } = await contain(admin, report, { containTo });
  console.log(
    decision.action === 'lower_rollout'
      ? `\nContainment: rollout lowered from ${decision.from}% to ${rolloutAfter}%. ${decision.reason} Raising it again is a person's decision.`
      : `\nContainment: nothing changed. ${decision.reason}`,
  );
  if (values.out) console.log(`Report written to ${values.out}`);
  return EXIT_CODE[report.verdict.decision];
}

/** Asks the model to find the cause of a failed audit in an application's source and drafts the fix. */
async function diagnoseCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { repo: { type: 'string' }, out: { type: 'string' }, branch: { type: 'string' } },
  });
  const reportPath = positionals[0];
  if (!reportPath || !values.repo) throw new Error(USAGE);
  const report = parseReport(readJson(reportPath));
  if (report.verdict.decision !== 'blocked') {
    throw new Error(`This audit is "${report.verdict.decision}"; there is no failure to diagnose.`);
  }

  const repo = new Repo(values.repo);
  const run = await diagnose(report, repo);
  const { diagnosis } = run;
  console.log(`Diagnosis (${run.model}, confidence ${diagnosis.confidence}):\n${diagnosis.summary}`);
  if (diagnosis.mechanism) console.log(`\nHow it happens:\n${diagnosis.mechanism}`);
  console.log(
    `\nRead ${run.filesRead.length} file(s) in ${run.modelTurns} model turn(s); ` +
      `${run.usage.inputTokens} input and ${run.usage.outputTokens} output tokens.`,
  );
  if (!diagnosis.found || diagnosis.edits.length === 0) {
    console.log('\nNo fix was proposed.');
    return 1;
  }

  // The proposal only becomes a patch if every edit applies cleanly and unambiguously.
  const changes = applyEdits(repo, diagnosis.edits);
  // One line, whatever the model returned, so it is a valid commit subject.
  const subject = diagnosis.title.split('\n')[0]!.trim().replace(/\.$/, '').slice(0, 72);
  const title = `fix: ${subject || 'correct experiment exposure reporting'}`;
  const body = fixDescription(report, run);
  const { patch, branch, commit } = buildPatch(repo.root, changes, {
    branch: values.branch,
    message: values.branch ? `${title}\n\n${body}` : undefined,
  });
  console.log(`\nProposed change (${diagnosis.location}):\n${patch}`);
  console.log(`To verify: ${diagnosis.verification}`);

  const prefix = values.out ?? reportPath.replace(/\.json$/, '') + '.fix';
  mkdirSync(dirname(prefix), { recursive: true });
  writeFileSync(`${prefix}.patch`, patch);
  writeFileSync(`${prefix}.md`, `# ${title}\n\n${body}\n`);
  console.log(`\nPatch written to ${prefix}.patch and its description to ${prefix}.md`);
  if (branch) console.log(`Branch ${branch} created with commit ${commit}. Nothing was merged or pushed.`);
  return 0;
}

/** The pull request description: what was measured, what was found, what to check. */
function fixDescription(report: AuditReport, run: Awaited<ReturnType<typeof diagnose>>): string {
  const failed = report.checks.filter((check) => check.status === 'fail');
  return [
    run.diagnosis.summary,
    '',
    '## What the audit measured',
    ...failed.map((check) => `- **${check.title}:** ${check.summary}`),
    '',
    '## How the code causes it',
    run.diagnosis.mechanism,
    '',
    '## How to verify',
    run.diagnosis.verification,
    '',
    `Proposed by Notary's diagnosing agent (${run.model}, confidence ${run.diagnosis.confidence}) from the audit of ` +
      `experiment ${report.experiment.id}. A person has to review and merge it.`,
  ].join('\n');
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
  guard,
  diagnose: diagnoseCommand,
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
