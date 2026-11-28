#!/usr/bin/env node
// Notary's command line.
//
//   notary audit <experiment id> [--looks N] [--no-refresh] [--out report.json] [--json]
//   notary approve <report.json> --variant <key> --by <name> [--accept id,id] [--out certificate.json]
//   notary ship <certificate.json> --report <report.json>
//   notary guard <experiment id> --contain-to <percent> [--looks N] [--no-refresh] [--out report.json]
//   notary diagnose <report.json> --repo <directory> [--out <path prefix>] [--branch <name>]
//                   [--app <directory>] [--check <command>] [--rerun <command>] [--attempts N]
//
// Exit codes for `audit` and `guard`: 0 certifiable, 1 blocked, 2 no winner.
// Any command exits 3 on an error.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { diagnose } from './agent/diagnose.ts';
import type { DiagnosisRun, FailedAttempt } from './agent/diagnose.ts';
import { applyEdits, EditError } from './agent/edits.ts';
import type { FileChange } from './agent/edits.ts';
import { contain } from './agent/guard.ts';
import { openPatchedTree } from './agent/patch.ts';
import { Repo } from './agent/repo.ts';
import { failureForModel, verifyFix } from './agent/verify.ts';
import type { FixVerification, VerifyPlan } from './agent/verify.ts';
import { auditExperiment } from './audit/live.ts';
import { renderReport } from './audit/render.ts';
import type { AuditReport } from './audit/run.ts';
import { loadConfig } from './config.ts';
import { FlagsmithAdmin } from './flagsmith/admin.ts';
import { approve, parseCertificate, parseReport } from './gate/certificate.ts';
import { ship } from './gate/ship.ts';

const USAGE = `Usage:
  notary audit <experiment id> [--looks N] [--no-refresh] [--out report.json] [--json]
  notary approve <report.json> --variant <key> --by <name> [--accept id,id] [--out certificate.json]
  notary ship <certificate.json> --report <report.json>
  notary guard <experiment id> --contain-to <percent> [--looks N] [--no-refresh] [--out report.json]
  notary diagnose <report.json> --repo <directory> [--out <path prefix>] [--branch <name>]
                  [--app <directory>] [--check <command>] [--rerun <command>] [--attempts N]

--check and --rerun try the proposed fix on a temporary copy of the application in --app
(default: --repo). --rerun has to print the id of the experiment it ran as its last line.`;

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

const EXIT_CODE = { certifiable: 0, blocked: 1, no_winner: 2 } as const;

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

function printDiagnosis(run: DiagnosisRun): void {
  const { diagnosis } = run;
  console.log(`Diagnosis (${run.model}, confidence ${diagnosis.confidence}):\n${diagnosis.summary}`);
  if (diagnosis.mechanism) console.log(`\nHow it happens:\n${diagnosis.mechanism}`);
  console.log(
    `\nRead ${run.filesRead.length} file(s) in ${run.modelTurns} model turn(s); ` +
      `${run.usage.inputTokens} input and ${run.usage.outputTokens} output tokens.`,
  );
}

function printVerification(verification: FixVerification): void {
  const { check, rerun } = verification;
  if (check) {
    console.log(
      check.passed
        ? `Check passed (${check.seconds} s): ${check.command}`
        : `Check FAILED (${check.exitCode === null ? 'stopped' : `exit code ${check.exitCode}`}): ${check.command}\n${check.outputTail}`,
    );
  }
  if (rerun) {
    if (rerun.audit) console.log(`\nAudit of the fresh experiment run on the patched code:\n\n${renderReport(rerun.audit)}\n`);
    else console.log(rerun.command.outputTail);
    console.log(`Rerun ${rerun.passed ? 'passed' : 'FAILED'}: ${rerun.detail}`);
  }
}

/**
 * Asks the model to find the cause of a failed audit in an application's
 * source and drafts the fix. With --check or --rerun the fix is tried out on a
 * temporary copy first, and a fix that does not hold up is sent back to the
 * model once before giving up.
 */
async function diagnoseCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      repo: { type: 'string' },
      out: { type: 'string' },
      branch: { type: 'string' },
      app: { type: 'string' },
      check: { type: 'string' },
      rerun: { type: 'string' },
      attempts: { type: 'string' },
    },
  });
  const reportPath = positionals[0];
  if (!reportPath || !values.repo) throw new Error(USAGE);
  const report = parseReport(readJson(reportPath));
  if (report.verdict.decision !== 'blocked') {
    throw new Error(`This audit is "${report.verdict.decision}"; there is no failure to diagnose.`);
  }
  const plan: VerifyPlan | null =
    values.check || values.rerun
      ? { appDirectory: values.app ?? values.repo, checkCommand: values.check, rerunCommand: values.rerun }
      : null;
  const attempts = Number(values.attempts ?? (plan ? 2 : 1));
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 5) throw new Error('--attempts has to be between 1 and 5.');
  const prefix = values.out ?? reportPath.replace(/\.json$/, '') + '.fix';

  const repo = new Repo(values.repo);
  const earlier: FailedAttempt[] = [];
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) console.log(`\nAttempt ${attempt} of ${attempts}: asking for a corrected fix.\n`);
    const run = await diagnose(report, repo, undefined, earlier);
    const { diagnosis } = run;
    printDiagnosis(run);
    if (!diagnosis.found || diagnosis.edits.length === 0) {
      console.log('\nNo fix was proposed.');
      return 1;
    }

    // The proposal only becomes a patch if every edit applies cleanly and unambiguously.
    let changes: FileChange[];
    try {
      changes = applyEdits(repo, diagnosis.edits);
    } catch (error) {
      if (!(error instanceof EditError) || attempt === attempts) throw error;
      console.log(`\nThe proposed edits could not be applied: ${error.message}`);
      earlier.push({ diagnosis, failure: `The edits could not be applied: ${error.message}` });
      continue;
    }

    const tree = openPatchedTree(repo.root, changes);
    try {
      console.log(`\nProposed change (${diagnosis.location}):\n${tree.patch}`);
      let verification: FixVerification | null = null;
      if (plan) {
        console.log('Trying the change out on a temporary copy of the application...');
        verification = await verifyFix(plan, tree, report, {
          audit: (experimentId) =>
            auditExperiment(new FlagsmithAdmin(loadConfig()), { experimentId, looks: 1, refresh: true }),
          onProgress: (text) => process.stderr.write(text),
        });
        printVerification(verification);
        if (!verification.verified && attempt < attempts) {
          earlier.push({ diagnosis, failure: failureForModel(verification) });
          continue;
        }
      }

      // One line, whatever the model returned, so it is a valid commit subject.
      const subject = diagnosis.title.split('\n')[0]!.trim().replace(/\.$/, '').slice(0, 72);
      const title = `fix: ${subject || 'correct experiment exposure reporting'}`;
      const body = fixDescription(report, run, verification);
      const failed = verification !== null && !verification.verified;
      mkdirSync(dirname(prefix), { recursive: true });
      writeFileSync(`${prefix}.patch`, tree.patch);
      writeFileSync(`${prefix}.md`, `# ${failed ? 'NOT VERIFIED: ' : ''}${title}\n\n${body}\n`);
      if (verification?.rerun?.audit) writeJson(`${prefix}.rerun-audit.json`, verification.rerun.audit);
      console.log(`\nPatch written to ${prefix}.patch and its description to ${prefix}.md`);

      if (failed) {
        console.log('The change did NOT hold up when tried, so it is not offered as a branch. Read the output above.');
        return 1;
      }
      if (!verification) console.log(`Nothing was run to verify it. The model's suggestion: ${diagnosis.verification}`);
      if (values.branch) {
        const commit = tree.commit(values.branch, `${title}\n\n${body}`);
        console.log(`Branch ${values.branch} created with commit ${commit}. Nothing was merged or pushed.`);
      }
      return 0;
    } finally {
      tree.close();
    }
  }
  return 1;
}

/** What was actually run against the patched code, for the description a reviewer reads. */
function verificationLines(verification: FixVerification | null): string[] {
  if (!verification) return ['Nothing was run against this change. It is unverified.'];
  const lines: string[] = [];
  const { check, rerun } = verification;
  if (check) {
    lines.push(`- \`${check.command}\` ${check.passed ? 'passed' : '**failed**'} with the change applied.`);
  }
  if (rerun) {
    lines.push(`- ${rerun.detail}`);
    if (rerun.audit) {
      const { decision, winners } = rerun.audit.verdict;
      lines.push(
        `- Verdict of that audit: ${decision.replace('_', ' ')}${winners.length > 0 ? ` (${winners.join(', ')})` : ''}.`,
      );
    }
  }
  return lines;
}

/** The pull request description: what was measured, what was found, what was tried. */
function fixDescription(report: AuditReport, run: DiagnosisRun, verification: FixVerification | null): string {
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
    '## What was run before offering this',
    ...verificationLines(verification),
    '',
    '## How to check it yourself',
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
