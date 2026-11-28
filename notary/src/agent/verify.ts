// Tries a proposed fix out before it is offered to anyone.
//
// Two optional steps, both run against the patched copy of the application in
// the temporary checkout, never against the developer's working tree:
//   check  - a command of the application's own, such as its type check
//   rerun  - a command that starts the patched application, runs a fresh
//            experiment through it and prints that experiment's id; Notary
//            then audits the fresh experiment
// A fix counts as verified only if every step that was asked for passed.

import { spawn } from 'node:child_process';
import { existsSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import type { AuditReport } from '../audit/run.ts';
import type { PatchedTree } from './patch.ts';

export interface VerifyPlan {
  /** The application's folder in the real checkout. Commands run in its patched copy. */
  appDirectory: string;
  checkCommand?: string;
  /** Has to print the id of the experiment it ran as the last line of its standard output. */
  rerunCommand?: string;
  /** Longest a single command may take. */
  timeoutMs?: number;
}

export interface CommandOutcome {
  command: string;
  passed: boolean;
  /** Null when the command was stopped for taking too long. */
  exitCode: number | null;
  /** The end of what the command printed, for the report. */
  outputTail: string;
  seconds: number;
}

export interface RerunOutcome {
  command: CommandOutcome;
  experimentId: number | null;
  /** The audit of the fresh experiment; null if the command did not produce one. */
  audit: AuditReport | null;
  /** Checks that failed in the original audit and no longer fail. */
  cleared: string[];
  /** Checks that failed in the original audit and still fail. */
  stillFailing: string[];
  /** Checks that fail now and did not before. */
  newFailures: string[];
  passed: boolean;
  /** One plain sentence saying what happened. */
  detail: string;
}

export interface FixVerification {
  check: CommandOutcome | null;
  rerun: RerunOutcome | null;
  verified: boolean;
}

const DEFAULT_TIMEOUT_MS = 15 * 60_000;
const TAIL_CHARACTERS = 2_000;
/** Never handed to an application's commands: they have no use for it. */
const WITHHELD_ENVIRONMENT = ['ANTHROPIC_API_KEY'];

export interface RunOptions {
  cwd: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  /** Receives the command's standard error as it arrives, so a long run shows progress. */
  onProgress?: (text: string) => void;
}

/** Runs a shell command and waits for it; never throws for a failing command. */
export function runCommand(command: string, options: RunOptions): Promise<CommandOutcome & { stdout: string }> {
  const started = Date.now();
  const env: Record<string, string | undefined> = { ...process.env, ...options.env };
  for (const name of WITHHELD_ENVIRONMENT) delete env[name];

  return new Promise((resolve) => {
    // Its own process group, so a timeout stops whatever the command started as well.
    const child = spawn('bash', ['-c', command], { cwd: options.cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let combined = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, 'SIGTERM');
      } catch {
        // already gone
      }
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      combined += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      combined += chunk.toString();
      options.onProgress?.(chunk.toString());
    });
    const finish = (exitCode: number | null, note = '') => {
      clearTimeout(timer);
      const output = (combined + note).trim();
      resolve({
        command,
        passed: exitCode === 0 && !timedOut,
        exitCode: timedOut ? null : exitCode,
        outputTail: output.length > TAIL_CHARACTERS ? `...${output.slice(-TAIL_CHARACTERS)}` : output,
        seconds: Math.round((Date.now() - started) / 1000),
        stdout,
      });
    };
    child.on('error', (error) => finish(null, `\n${error.message}`));
    child.on('close', (code) => finish(code, timedOut ? '\n(stopped: it took too long)' : ''));
  });
}

/** The experiment id a rerun command reports: the last non-empty line of its output, if it is a whole number. */
export function experimentIdFrom(stdout: string): number | null {
  const lines = stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  const last = lines[lines.length - 1];
  return last !== undefined && /^\d+$/.test(last) ? Number(last) : null;
}

const failedIds = (report: AuditReport): string[] =>
  report.checks.filter((check) => check.status === 'fail').map((check) => check.id);

/**
 * Compares the audit of the fresh experiment with the one that failed. The fix
 * holds if the fresh audit is not blocked: every check ran and none of them
 * failed for the experiment as a whole.
 */
export function compareAudits(
  before: AuditReport,
  after: AuditReport,
): Pick<RerunOutcome, 'cleared' | 'stillFailing' | 'newFailures' | 'passed' | 'detail'> {
  const failedBefore = failedIds(before);
  const failedAfter = failedIds(after);
  const cleared = failedBefore.filter((id) => !failedAfter.includes(id));
  const stillFailing = failedBefore.filter((id) => failedAfter.includes(id));
  const newFailures = failedAfter.filter((id) => !failedBefore.includes(id));
  const passed = after.verdict.decision !== 'blocked';
  const titles = (ids: string[], report: AuditReport) =>
    ids.map((id) => report.checks.find((check) => check.id === id)?.title ?? id).join('; ');
  const detail = passed
    ? `A fresh experiment (${after.experiment.id}) run on the patched code passes the audit` +
      (cleared.length > 0 ? `; no longer failing: ${titles(cleared, before)}.` : '.')
    : `A fresh experiment (${after.experiment.id}) run on the patched code is still blocked: ${after.verdict.blockers.join(' ')}`;
  return { cleared, stillFailing, newFailures, passed, detail };
}

/**
 * Dependencies are not part of the checkout, so the patched copy borrows the
 * real folder's `node_modules`. Nothing is installed or downloaded.
 */
export function linkDependencies(appDirectory: string, patchedDirectory: string): void {
  const source = path.join(appDirectory, 'node_modules');
  const target = path.join(patchedDirectory, 'node_modules');
  if (existsSync(source) && !existsSync(target)) symlinkSync(source, target, 'dir');
}

export interface VerifyDeps {
  /** Audits the experiment the rerun produced, asking Flagsmith for fresh results. */
  audit: (experimentId: number) => Promise<AuditReport>;
  run?: typeof runCommand;
  onProgress?: (text: string) => void;
}

export async function verifyFix(
  plan: VerifyPlan,
  tree: Pick<PatchedTree, 'pathOf'>,
  before: AuditReport,
  deps: VerifyDeps,
): Promise<FixVerification> {
  const run = deps.run ?? runCommand;
  const appDirectory = path.resolve(plan.appDirectory);
  const cwd = tree.pathOf(appDirectory);
  if (!existsSync(cwd)) throw new Error(`${plan.appDirectory} is not part of the repository's committed files.`);
  linkDependencies(appDirectory, cwd);
  const options: RunOptions = {
    cwd,
    timeoutMs: plan.timeoutMs,
    onProgress: deps.onProgress,
    env: { NOTARY_ORIGINAL_DIR: appDirectory, NOTARY_EXPERIMENT_ID: String(before.experiment.id) },
  };

  let check: CommandOutcome | null = null;
  if (plan.checkCommand) {
    const { stdout: _stdout, ...outcome } = await run(plan.checkCommand, options);
    check = outcome;
    // No point running an experiment through code that does not build.
    if (!check.passed) return { check, rerun: null, verified: false };
  }

  let rerun: RerunOutcome | null = null;
  if (plan.rerunCommand) {
    const { stdout, ...command } = await run(plan.rerunCommand, options);
    const experimentId = command.passed ? experimentIdFrom(stdout) : null;
    const nothing = { experimentId, audit: null, cleared: [], stillFailing: [], newFailures: [], passed: false };
    if (!command.passed) {
      rerun = { command, ...nothing, detail: 'The command that reruns the experiment failed.' };
    } else if (experimentId === null) {
      rerun = { command, ...nothing, detail: 'The rerun command did not print an experiment id on its last line.' };
    } else {
      const audit = await deps.audit(experimentId);
      rerun = { command, experimentId, audit, ...compareAudits(before, audit) };
    }
  }

  return { check, rerun, verified: (check?.passed ?? true) && (rerun?.passed ?? true) };
}

/** What went wrong, in words the model can act on when it is asked to try again. */
export function failureForModel(verification: FixVerification): string {
  if (verification.check && !verification.check.passed) {
    return `The application's own check failed with the change applied.\nCommand: ${verification.check.command}\nOutput:\n${verification.check.outputTail}`;
  }
  const rerun = verification.rerun;
  if (rerun && !rerun.passed) {
    if (!rerun.audit) return `${rerun.detail}\nOutput:\n${rerun.command.outputTail}`;
    const failing = rerun.audit.checks
      .filter((check) => check.status === 'fail')
      .map((check) => `[FAIL] ${check.title}: ${check.summary}`);
    return [
      'A fresh experiment was run through the application with the change applied, and its audit still fails.',
      ...failing,
      ...rerun.audit.verdict.blockers,
    ].join('\n');
  }
  return 'The change could not be verified.';
}
