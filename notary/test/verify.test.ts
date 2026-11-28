import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildRetryMessage } from '../src/agent/diagnose.ts';
import type { Diagnosis } from '../src/agent/diagnose.ts';
import { openPatchedTree } from '../src/agent/patch.ts';
import {
  compareAudits,
  experimentIdFrom,
  failureForModel,
  linkDependencies,
  runCommand,
  verifyFix,
} from '../src/agent/verify.ts';
import type { CommandOutcome } from '../src/agent/verify.ts';
import type { AuditReport } from '../src/audit/run.ts';
import { decideVerdict } from '../src/audit/verdict.ts';
import type { CheckResult } from '../src/types.ts';

const check = (id: string, status: CheckResult['status']): CheckResult => ({
  id,
  title: `Title of ${id}`,
  status,
  summary: `Summary of ${id}`,
  evidence: {},
});

function audit(id: number, statuses: Record<string, CheckResult['status']>, winners: string[] = []): AuditReport {
  const checks = Object.entries(statuses).map(([checkId, status]) => check(checkId, status));
  return {
    schema: 'notary-audit/1',
    generatedAt: '2026-11-28T06:05:00.000Z',
    experiment: {
      id,
      name: 'checkout',
      flag: 'checkout_button',
      status: 'running',
      environmentKey: 'env',
      startedAt: '2026-11-28T00:00:00.000Z',
      rolloutPercentage: 100,
      maxRolloutPercentage: 100,
      split: { control: 0.5, buy_now: 0.5 },
      optionIds: { buy_now: 11 },
    },
    primaryMetric: { id: 5, name: 'Purchase', event: 'purchase' },
    reported: { asOf: '2026-11-28T06:00:00.000Z', isFinal: false, metrics: [] },
    checks,
    verdict: decideVerdict(winners, checks),
    notes: [],
  };
}

const failing = audit(7, { assignment: 'fail', certified: 'fail', srm: 'fail' }, ['buy_now']);
const clean = audit(8, { assignment: 'pass', certified: 'pass', srm: 'pass' });

describe('runCommand', () => {
  const cwd = tmpdir();

  it('reports a passing command and what it printed', async () => {
    const outcome = await runCommand('echo progress >&2; echo 42', { cwd });
    expect(outcome).toMatchObject({ passed: true, exitCode: 0, stdout: '42\n' });
    expect(outcome.outputTail).toContain('progress');
  });

  it('reports a failing command without throwing', async () => {
    const outcome = await runCommand('echo broken >&2; exit 3', { cwd });
    expect(outcome).toMatchObject({ passed: false, exitCode: 3 });
    expect(outcome.outputTail).toContain('broken');
  });

  it('runs in the given folder with the given variables', async () => {
    const outcome = await runCommand('pwd; echo "$NOTARY_ORIGINAL_DIR"', { cwd: '/', env: { NOTARY_ORIGINAL_DIR: '/app' } });
    expect(outcome.stdout).toBe('/\n/app\n');
  });

  it('never hands the model API key to the command', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-test-not-a-real-key';
    try {
      const outcome = await runCommand('echo "${ANTHROPIC_API_KEY:-withheld}"', { cwd });
      expect(outcome.stdout).toBe('withheld\n');
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it('stops a command that takes too long, with what it started', async () => {
    const outcome = await runCommand('sleep 30 & sleep 30', { cwd, timeoutMs: 200 });
    expect(outcome).toMatchObject({ passed: false, exitCode: null });
    expect(outcome.outputTail).toContain('took too long');
    expect(outcome.seconds).toBeLessThan(5);
  });

  it('streams standard error as progress', async () => {
    const seen: string[] = [];
    await runCommand('echo step one >&2', { cwd, onProgress: (text) => seen.push(text) });
    expect(seen.join('')).toBe('step one\n');
  });
});

describe('experimentIdFrom', () => {
  it('takes a whole number on the last non-empty line', () => {
    expect(experimentIdFrom('{"totals":{}}\n31\n\n')).toBe(31);
    expect(experimentIdFrom('31')).toBe(31);
  });

  it('returns null for anything else', () => {
    expect(experimentIdFrom('')).toBeNull();
    expect(experimentIdFrom('31\ndone')).toBeNull();
    expect(experimentIdFrom('experiment 31')).toBeNull();
    expect(experimentIdFrom('3.5')).toBeNull();
  });
});

describe('compareAudits', () => {
  it('passes when the fresh audit is not blocked, and lists what cleared', () => {
    const result = compareAudits(failing, clean);
    expect(result.passed).toBe(true);
    expect(result.cleared).toEqual(['assignment', 'certified', 'srm']);
    expect(result.stillFailing).toEqual([]);
    expect(result.detail).toContain('experiment (8)');
    expect(result.detail).toContain('no longer failing: Title of assignment; Title of certified; Title of srm.');
  });

  it('fails when a check still fails on the patched code', () => {
    const half = audit(9, { assignment: 'pass', certified: 'pass', srm: 'fail' });
    const result = compareAudits(failing, half);
    expect(result.passed).toBe(false);
    expect(result.cleared).toEqual(['assignment', 'certified']);
    expect(result.stillFailing).toEqual(['srm']);
    expect(result.detail).toContain('still blocked: Failed: Title of srm.');
  });

  it('fails when the fix breaks something that worked before', () => {
    const before = audit(7, { assignment: 'pass', certified: 'pass', srm: 'fail' });
    const after = audit(9, { assignment: 'fail', certified: 'pass', srm: 'pass' });
    const result = compareAudits(before, after);
    expect(result.passed).toBe(false);
    expect(result.newFailures).toEqual(['assignment']);
  });

  it('fails when the fresh audit could not run its checks', () => {
    expect(compareAudits(failing, audit(9, {})).passed).toBe(false);
  });
});

describe('linkDependencies', () => {
  it('links node_modules into the patched copy, once, and only if there is one', () => {
    const base = mkdtempSync(path.join(tmpdir(), 'notary-link-'));
    try {
      const app = path.join(base, 'app');
      const patched = path.join(base, 'patched');
      const bare = path.join(base, 'bare');
      for (const folder of [path.join(app, 'node_modules'), patched, bare]) mkdirSync(folder, { recursive: true });
      linkDependencies(app, patched);
      linkDependencies(app, patched);
      expect(lstatSync(path.join(patched, 'node_modules')).isSymbolicLink()).toBe(true);
      linkDependencies(bare, patched);
      expect(existsSync(path.join(bare, 'node_modules'))).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('verifyFix', () => {
  let base: string;
  let app: string;
  let patched: string;
  const tree = { pathOf: (original: string) => path.join(patched, path.relative(app, original)) };
  const ok = (stdout = ''): CommandOutcome & { stdout: string } => ({
    command: 'x',
    passed: true,
    exitCode: 0,
    outputTail: stdout,
    seconds: 1,
    stdout,
  });
  const bad = (): CommandOutcome & { stdout: string } => ({ ...ok(), passed: false, exitCode: 2, outputTail: 'error TS2339' });

  beforeAll(() => {
    base = mkdtempSync(path.join(tmpdir(), 'notary-verify-'));
    app = path.join(base, 'app');
    patched = path.join(base, 'patched');
    mkdirSync(app);
    mkdirSync(patched);
  });
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  it('runs both steps in the patched copy and audits the experiment the rerun reports', async () => {
    const calls: { command: string; cwd: string; env?: Record<string, string> }[] = [];
    const audited: number[] = [];
    const verification = await verifyFix(
      { appDirectory: app, checkCommand: 'check', rerunCommand: 'rerun' },
      tree,
      failing,
      {
        run: async (command, options) => {
          calls.push({ command, cwd: options.cwd, env: options.env });
          return command === 'rerun' ? ok('some output\n8\n') : ok();
        },
        audit: async (experimentId) => {
          audited.push(experimentId);
          return clean;
        },
      },
    );
    expect(calls.map((call) => call.command)).toEqual(['check', 'rerun']);
    expect(calls.every((call) => call.cwd === patched)).toBe(true);
    expect(calls[0]!.env).toEqual({ NOTARY_ORIGINAL_DIR: app, NOTARY_EXPERIMENT_ID: '7' });
    expect(audited).toEqual([8]);
    expect(verification.verified).toBe(true);
    expect(verification.rerun).toMatchObject({ experimentId: 8, passed: true });
  });

  it('does not rerun an experiment through code that fails its own check', async () => {
    const commands: string[] = [];
    const verification = await verifyFix({ appDirectory: app, checkCommand: 'check', rerunCommand: 'rerun' }, tree, failing, {
      run: async (command) => {
        commands.push(command);
        return bad();
      },
      audit: async () => clean,
    });
    expect(commands).toEqual(['check']);
    expect(verification).toMatchObject({ verified: false, rerun: null });
    expect(failureForModel(verification)).toContain('error TS2339');
  });

  it('is not verified when the rerun prints no experiment id or exits with an error', async () => {
    const noId = await verifyFix({ appDirectory: app, rerunCommand: 'rerun' }, tree, failing, {
      run: async () => ok('all done\n'),
      audit: async () => clean,
    });
    expect(noId.verified).toBe(false);
    expect(noId.rerun!.detail).toContain('did not print an experiment id');

    const crashed = await verifyFix({ appDirectory: app, rerunCommand: 'rerun' }, tree, failing, {
      run: async () => ({ ...bad(), stdout: '8\n' }),
      audit: async () => {
        throw new Error('must not audit after a failed command');
      },
    });
    expect(crashed.verified).toBe(false);
    expect(crashed.rerun!.experimentId).toBeNull();
  });

  it('is not verified when the fresh experiment still fails, and says which checks for the model', async () => {
    const stillBad = audit(9, { assignment: 'fail', certified: 'pass', srm: 'pass' });
    const verification = await verifyFix({ appDirectory: app, rerunCommand: 'rerun' }, tree, failing, {
      run: async () => ok('9\n'),
      audit: async () => stillBad,
    });
    expect(verification.verified).toBe(false);
    const message = failureForModel(verification);
    expect(message).toContain('[FAIL] Title of assignment: Summary of assignment');
    expect(message).not.toContain('Title of srm');
  });

  it('is verified by a passing check alone when no rerun was asked for', async () => {
    const verification = await verifyFix({ appDirectory: app, checkCommand: 'check' }, tree, failing, {
      run: async () => ok(),
      audit: async () => clean,
    });
    expect(verification).toMatchObject({ verified: true, rerun: null });
  });

  it('refuses a folder that is not in the patched checkout', async () => {
    await expect(
      verifyFix({ appDirectory: path.join(base, 'elsewhere'), checkCommand: 'check' }, tree, failing, {
        run: async () => ok(),
        audit: async () => clean,
      }),
    ).rejects.toThrow(/not part of the repository/);
  });
});

describe('openPatchedTree', () => {
  let repoRoot: string;
  const git = (args: string[]) => execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8' });
  const change = { file: 'App.tsx', before: 'const b = 2;\n', after: 'const b = 3;\n' };

  beforeAll(() => {
    repoRoot = mkdtempSync(path.join(tmpdir(), 'notary-tree-'));
    execFileSync('git', ['init', '--quiet', '-b', 'main', repoRoot]);
    git(['config', 'user.name', 'Test']);
    git(['config', 'user.email', 'test@example.com']);
    mkdirSync(path.join(repoRoot, 'app', 'src'), { recursive: true });
    mkdirSync(path.join(repoRoot, 'app', 'node_modules'));
    writeFileSync(path.join(repoRoot, '.gitignore'), 'node_modules/\n');
    writeFileSync(path.join(repoRoot, 'app', 'src', 'App.tsx'), change.before);
    git(['add', '--all']);
    git(['commit', '--quiet', '-m', 'initial']);
  });
  afterAll(() => rmSync(repoRoot, { recursive: true, force: true }));

  it('maps real paths into the temporary checkout, where the edit is applied', () => {
    const tree = openPatchedTree(path.join(repoRoot, 'app', 'src'), [change]);
    try {
      const patchedApp = tree.pathOf(path.join(repoRoot, 'app'));
      expect(patchedApp).toBe(path.join(tree.root, 'app'));
      expect(execFileSync('cat', [path.join(patchedApp, 'src', 'App.tsx')], { encoding: 'utf8' })).toBe(change.after);
    } finally {
      tree.close();
    }
    expect(existsSync(tree.root)).toBe(false);
    expect(git(['worktree', 'list']).trim().split('\n')).toHaveLength(1);
  });

  it('commits only the edited files, not what trying the fix left behind', () => {
    const tree = openPatchedTree(path.join(repoRoot, 'app', 'src'), [change]);
    try {
      const patchedApp = tree.pathOf(path.join(repoRoot, 'app'));
      // A linked dependency folder is a symlink, which a "node_modules/" ignore rule does not cover.
      linkDependencies(path.join(repoRoot, 'app'), patchedApp);
      writeFileSync(path.join(patchedApp, 'leftover.log'), 'noise');
      tree.commit('notary/fix-tree', 'fix: use three');
    } finally {
      tree.close();
    }
    expect(git(['show', '--stat', '--format=', 'notary/fix-tree']).trim().split('\n')[0]).toContain('app/src/App.tsx');
    expect(git(['show', '--name-only', '--format=', 'notary/fix-tree']).trim()).toBe('app/src/App.tsx');
    expect(git(['status', '--porcelain'])).toBe('');
  });
});

describe('buildRetryMessage', () => {
  const diagnosis: Diagnosis = {
    found: true,
    title: 'Use the SDK to record the exposure',
    summary: '',
    mechanism: '',
    location: 'App.tsx:39',
    edits: [{ file: 'App.tsx', find: 'old line', replace: 'new line' }],
    confidence: 'high',
    verification: '',
  };

  it('is empty on a first attempt', () => {
    expect(buildRetryMessage([])).toBe('');
  });

  it('tells the model what was tried, what happened, and that nothing was applied', () => {
    const message = buildRetryMessage([{ diagnosis, failure: 'error TS2339: no such property' }]);
    expect(message).toContain('never applied');
    expect(message).toContain('"find": "old line"');
    expect(message).toContain('error TS2339: no such property');
  });
});
