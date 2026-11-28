import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildEvidenceMessage } from '../src/agent/diagnose.ts';
import { applyEdits, EditError } from '../src/agent/edits.ts';
import { contain, decideContainment } from '../src/agent/guard.ts';
import { buildPatch, PatchError } from '../src/agent/patch.ts';
import { isSecretFile, Repo, RepoAccessError } from '../src/agent/repo.ts';
import type { AuditReport } from '../src/audit/run.ts';
import type { FlagsmithAdmin } from '../src/flagsmith/admin.ts';
import type { CheckResult, ExperimentInfo } from '../src/types.ts';

let root: string;
let outside: string;

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'notary-repo-'));
  outside = mkdtempSync(path.join(tmpdir(), 'notary-outside-'));
  const write = (file: string, content: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  };
  write('src/App.tsx', 'const a = 1;\nflagsmith.trackExposureEvent(flagName, { value: variant });\nconst b = 2;\n');
  write('src/session.ts', 'export const KEY = "store.session";\n');
  write('.env', 'API_KEY=supersecret\n');
  write('.env.local', 'VITE_KEY=alsosecret\n');
  write('config/credentials.json', '{"token":"supersecret"}');
  write('node_modules/pkg/index.js', 'trackExposureEvent()');
  write('package-lock.json', '{}');
  write('node_modules/@acme/sdk/types.d.ts', 'export declare function track(name: string): void;\n');
  write('node_modules/@acme/sdk/lib/extra.d.ts', 'export {};\n');
  write('node_modules/@acme/sdk/index.js', 'module.exports = { apiKey: "supersecret" };');
  write('node_modules/@acme/sdk/node_modules/inner/inner.d.ts', 'export {};\n');
  writeFileSync(path.join(outside, 'passwd'), 'root:x:0:0');
  symlinkSync(path.join(outside, 'passwd'), path.join(root, 'src', 'link-out'));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe('Repo', () => {
  it('lists source files and leaves out secrets, dependencies and lock files', () => {
    // The symlink in src/ is not a regular file, so it is not listed either.
    expect(new Repo(root).list()).toEqual(['src/App.tsx', 'src/session.ts']);
  });

  it('reads a file with line numbers', () => {
    expect(new Repo(root).readNumbered('src/session.ts')).toBe('   1|export const KEY = "store.session";\n   2|');
  });

  it('refuses paths outside the root, by .. or by absolute path', () => {
    const repo = new Repo(root);
    expect(() => repo.read('../outside')).toThrow(RepoAccessError);
    expect(() => repo.read(path.join(outside, 'passwd'))).toThrow(/outside the repository/);
    expect(() => repo.read('src/../../etc/passwd')).toThrow(/outside the repository/);
  });

  it('refuses a symlink that points outside the root', () => {
    expect(() => new Repo(root).read('src/link-out')).toThrow(/outside the repository/);
  });

  it('refuses secret files and dependency folders even when asked by name', () => {
    const repo = new Repo(root);
    expect(() => repo.read('.env')).toThrow(/not available/);
    expect(() => repo.read('.env.local')).toThrow(/not available/);
    expect(() => repo.read('config/credentials.json')).toThrow(/not available/);
    expect(() => repo.read('node_modules/pkg/index.js')).toThrow(/not available/);
  });

  it('says so when a file does not exist', () => {
    expect(() => new Repo(root).read('src/missing.ts')).toThrow(/does not exist/);
  });

  it('searches without regard to case and never inside secrets or dependencies', () => {
    const repo = new Repo(root);
    expect(repo.search('TRACKEXPOSUREEVENT')).toEqual([
      'src/App.tsx:2: flagsmith.trackExposureEvent(flagName, { value: variant });',
    ]);
    expect(repo.search('supersecret')).toEqual([]);
    expect(repo.search('   ')).toEqual([]);
  });

  it("lists and reads only a dependency's type declarations", () => {
    const repo = new Repo(root);
    expect(repo.listPackageTypes('@acme/sdk')).toEqual(['lib/extra.d.ts', 'types.d.ts']);
    expect(repo.readPackageTypes('@acme/sdk', 'types.d.ts')).toContain('declare function track');
    expect(() => repo.readPackageTypes('@acme/sdk', 'index.js')).toThrow(/not a type declaration file/);
    expect(() => repo.readPackageTypes('@acme/sdk', '../../../.env')).toThrow(/not a type declaration file/);
    expect(() => repo.readPackageTypes('@acme/sdk', 'missing.d.ts')).toThrow(/does not exist/);
  });

  it('finds a dependency installed above the root, and rejects bad package names', () => {
    const repo = new Repo(path.join(root, 'src'));
    expect(repo.listPackageTypes('@acme/sdk')).toContain('types.d.ts');
    expect(() => repo.listPackageTypes('not-installed')).toThrow(/not installed/);
    expect(() => repo.listPackageTypes('../../etc')).toThrow(/not a package name/);
    expect(() => repo.listPackageTypes('@acme/sdk/../../..')).toThrow(/not a package name/);
  });

  it('recognises common secret file names', () => {
    for (const name of ['.env', '.env.production', 'flagsmith.env', 'server.pem', 'id_rsa', 'credentials.json']) {
      expect(isSecretFile(name)).toBe(true);
    }
    for (const name of ['App.tsx', 'environment.ts', 'session.ts']) expect(isSecretFile(name)).toBe(false);
  });
});

describe('applyEdits', () => {
  const find = 'flagsmith.trackExposureEvent(flagName, { value: variant });';

  it('replaces text that occurs exactly once', () => {
    const [change] = applyEdits(new Repo(root), [{ file: 'src/App.tsx', find, replace: 'flagsmith.getExperimentFlag(flagName);' }]);
    expect(change?.after).toBe('const a = 1;\nflagsmith.getExperimentFlag(flagName);\nconst b = 2;\n');
    expect(change?.before).toContain('trackExposureEvent');
  });

  it('applies several edits to one file in order', () => {
    const [change] = applyEdits(new Repo(root), [
      { file: 'src/App.tsx', find: 'const a = 1;', replace: 'const a = 10;' },
      { file: 'src/App.tsx', find: 'const b = 2;', replace: 'const b = 20;' },
    ]);
    expect(change?.after).toBe(`const a = 10;\n${find}\nconst b = 20;\n`);
    expect(change?.before).toBe(`const a = 1;\n${find}\nconst b = 2;\n`);
  });

  it('inserts replacement text literally, including $ sequences', () => {
    const [change] = applyEdits(new Repo(root), [{ file: 'src/App.tsx', find: 'const a = 1;', replace: "const a = '$&';" }]);
    expect(change?.after).toContain("const a = '$&';");
  });

  it('rejects text that is missing or ambiguous', () => {
    const repo = new Repo(root);
    expect(() => applyEdits(repo, [{ file: 'src/App.tsx', find: 'nothing like this', replace: 'x' }])).toThrow(/occurs 0 times/);
    expect(() => applyEdits(repo, [{ file: 'src/App.tsx', find: 'const', replace: 'let' }])).toThrow(/occurs 2 times/);
  });

  it('rejects empty, no-op and missing proposals', () => {
    const repo = new Repo(root);
    expect(() => applyEdits(repo, [])).toThrow(EditError);
    expect(() => applyEdits(repo, [{ file: 'src/App.tsx', find: '', replace: 'x' }])).toThrow(/nothing to find/);
    expect(() => applyEdits(repo, [{ file: 'src/App.tsx', find: 'const a = 1;', replace: 'const a = 1;' }])).toThrow(/changes nothing/);
  });

  it('cannot edit a secret file or a file outside the root', () => {
    const repo = new Repo(root);
    expect(() => applyEdits(repo, [{ file: '.env', find: 'supersecret', replace: 'x' }])).toThrow(/not available/);
    expect(() => applyEdits(repo, [{ file: '../x', find: 'a', replace: 'b' }])).toThrow(/outside the repository/);
  });
});

describe('applyEdits with the wrong indentation', () => {
  let indented: string;
  const source = [
    'export function show(decision) {',
    '  const banner = bannerFor(decision.offer);',
    '  if (banner) flags.markSeen(decision);',
    '  return banner;',
    '}',
    '',
    'export function start(decision) {',
    "  if (decision.offer === 'control') flags.markSeen(decision);",
    '  return decision;',
    '}',
    '',
  ].join('\n');

  beforeAll(() => {
    indented = mkdtempSync(path.join(tmpdir(), 'notary-indent-'));
    writeFileSync(path.join(indented, 'offers.ts'), source);
  });
  afterAll(() => rmSync(indented, { recursive: true, force: true }));

  const apply = (find: string, replace: string) =>
    applyEdits(new Repo(indented), [{ file: 'offers.ts', find, replace }])[0]!.after;

  it('finds a whole line whose indentation was miscounted and keeps the file\'s indentation', () => {
    const after = apply('    if (banner) flags.markSeen(decision);', '    flags.markSeen(decision);');
    expect(after).toContain('\n  flags.markSeen(decision);\n  return banner;');
    expect(after).not.toContain('if (banner)');
  });

  it('removes a whole line, with its line break, when asked to', () => {
    const after = apply("    if (decision.offer === 'control') flags.markSeen(decision);\n", '');
    expect(after).toContain('export function start(decision) {\n  return decision;\n}');
  });

  it('shifts a multi-line replacement and keeps its own nesting', () => {
    const after = apply(
      '      const banner = bannerFor(decision.offer);\n      if (banner) flags.markSeen(decision);',
      '      const banner = bannerFor(decision.offer);\n      if (decision.enrolled) {\n        flags.markSeen(decision);\n      }',
    );
    expect(after).toContain(
      '  const banner = bannerFor(decision.offer);\n  if (decision.enrolled) {\n    flags.markSeen(decision);\n  }\n  return banner;',
    );
  });

  it('still refuses when ignoring indentation leaves more than one place, or none', () => {
    expect(() => apply('      }', '      };')).toThrow(/occurs 0 times in offers.ts \(2 times when indentation is ignored\)/);
    expect(() => apply('    flags.markUnseen(decision);', 'x')).toThrow(/occurs 0 times in offers.ts; it has/);
  });

  it('does not loosen a match inside a line: only whole lines qualify', () => {
    expect(() => apply('markSeen(decision) ;', 'x')).toThrow(/occurs 0 times/);
  });
});

// ---------------------------------------------------------------------------

const check = (id: string, status: CheckResult['status'], evidence: Record<string, unknown> = {}): CheckResult => ({
  id,
  title: `Title of ${id}`,
  status,
  summary: `Summary of ${id}`,
  evidence,
});

function reportWith(overrides: {
  decision?: AuditReport['verdict']['decision'];
  status?: ExperimentInfo['status'];
  rollout?: number;
  checks?: CheckResult[];
}): AuditReport {
  return {
    schema: 'notary-audit/1',
    generatedAt: '2026-11-27T06:05:00.000Z',
    experiment: {
      id: 7,
      name: 'checkout',
      flag: 'checkout_button',
      status: overrides.status ?? 'running',
      environmentKey: 'env',
      startedAt: '2026-11-27T00:00:00.000Z',
      rolloutPercentage: overrides.rollout ?? 100,
      maxRolloutPercentage: 100,
      split: { control: 0.5, buy_now: 0.5 },
      optionIds: { buy_now: 11 },
    },
    primaryMetric: { id: 5, name: 'Purchase', event: 'purchase' },
    reported: {
      asOf: '2026-11-27T06:00:00.000Z',
      isFinal: false,
      metrics: [
        {
          metricId: 5,
          arms: { control: { n: 254, sum: 26, sumSquares: 26 }, buy_now: { n: 346, sum: 86, sumSquares: 86 } },
          inference: { buy_now: { lift: 1.4, ciLow: 0.5, ciHigh: 2.3, chanceToWin: 0.998 } },
        },
      ],
    },
    checks: overrides.checks ?? [check('assignment', 'fail'), check('srm', 'fail')],
    verdict: { decision: overrides.decision ?? 'blocked', winners: ['buy_now'], disqualified: [], blockers: [], warnings: [] },
    notes: [],
  };
}

describe('decideContainment', () => {
  const policy = { containTo: 10 };

  it('lowers the rollout to the limit when a check failed', () => {
    expect(decideContainment(reportWith({}), policy)).toEqual({
      action: 'lower_rollout',
      from: 100,
      to: 10,
      reason: 'Failed: Title of assignment; Title of srm.',
    });
  });

  it('acts on a paused experiment too, because it still serves variants', () => {
    expect(decideContainment(reportWith({ status: 'paused' }), policy).action).toBe('lower_rollout');
  });

  it('does nothing when no check failed', () => {
    expect(decideContainment(reportWith({ decision: 'certifiable' }), policy).action).toBe('none');
    expect(decideContainment(reportWith({ decision: 'no_winner' }), policy).action).toBe('none');
  });

  it('does nothing when the audit was blocked only because it could not run', () => {
    const decision = decideContainment(reportWith({ checks: [] }), policy);
    expect(decision).toEqual({ action: 'none', reason: 'The audit could not run its checks, so there is no finding to act on.' });
  });

  it('never raises a rollout', () => {
    expect(decideContainment(reportWith({ rollout: 5 }), policy).action).toBe('none');
    expect(decideContainment(reportWith({ rollout: 10 }), policy).action).toBe('none');
  });

  it('does nothing to an experiment that is not serving variants', () => {
    expect(decideContainment(reportWith({ status: 'completed' }), policy).action).toBe('none');
    expect(decideContainment(reportWith({ status: 'created' }), policy).action).toBe('none');
  });

  it('rejects a limit that is not a percentage', () => {
    expect(() => decideContainment(reportWith({}), { containTo: 150 })).toThrow(/between 0 and 100/);
    expect(() => decideContainment(reportWith({}), { containTo: Number.NaN })).toThrow(/between 0 and 100/);
  });
});

describe('contain', () => {
  function fakeAdmin(rolloutAfter: (asked: number) => number) {
    const calls: number[] = [];
    let current = 100;
    const admin = {
      setRolloutPercentage: async (_env: string, _id: number, percentage: number) => {
        calls.push(percentage);
        current = rolloutAfter(percentage);
      },
      getExperiment: async () => ({ rolloutPercentage: current }) as ExperimentInfo,
    } as unknown as FlagsmithAdmin;
    return { admin, calls };
  }

  it('sets the rollout and reads it back', async () => {
    const { admin, calls } = fakeAdmin((asked) => asked);
    const outcome = await contain(admin, reportWith({}), { containTo: 10 });
    expect(calls).toEqual([10]);
    expect(outcome.rolloutAfter).toBe(10);
  });

  it('calls nothing when there is nothing to do', async () => {
    const { admin, calls } = fakeAdmin((asked) => asked);
    const outcome = await contain(admin, reportWith({ decision: 'certifiable' }), { containTo: 10 });
    expect(calls).toEqual([]);
    expect(outcome.rolloutAfter).toBeNull();
  });

  it('fails loudly if Flagsmith did not apply the change', async () => {
    const { admin } = fakeAdmin(() => 100);
    await expect(contain(admin, reportWith({}), { containTo: 10 })).rejects.toThrow(/rollout is 100%, not 10%/);
  });
});

describe('buildEvidenceMessage', () => {
  const report = reportWith({
    checks: [
      check('assignment', 'fail', {
        counts: { ok: 537, mismatch: 63 },
        mismatchFlow: { buy_now: { gained: 63, lost: 0 } },
        sample: [{ identifier: 'alice@example.com', reported: ['buy_now'] }],
      }),
      check('multiplicity', 'pass', { treatmentArms: 1 }),
    ],
  });
  const message = buildEvidenceMessage(report);

  it('gives the model the flag, the event, the reported arms and the failed checks', () => {
    expect(message).toContain('Feature flag: checkout_button');
    expect(message).toContain('Conversion event: purchase');
    expect(message).toContain('"n": 346');
    expect(message).toContain('[FAIL] Title of assignment');
    expect(message).toContain('"gained": 63');
  });

  it('leaves out passing checks and never includes identifiers', () => {
    expect(message).not.toContain('Title of multiplicity');
    expect(message).not.toContain('alice@example.com');
    expect(message).not.toContain('"sample"');
  });
});

// ---------------------------------------------------------------------------

describe('buildPatch', () => {
  let repoRoot: string;
  const git = (args: string[]) => execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8' });

  beforeAll(() => {
    repoRoot = mkdtempSync(path.join(tmpdir(), 'notary-git-'));
    execFileSync('git', ['init', '--quiet', '-b', 'main', repoRoot]);
    git(['config', 'user.name', 'Test']);
    git(['config', 'user.email', 'test@example.com']);
    mkdirSync(path.join(repoRoot, 'app', 'src'), { recursive: true });
    writeFileSync(path.join(repoRoot, 'app', 'src', 'App.tsx'), 'const a = 1;\nconst b = 2;\n');
    git(['add', '--all']);
    git(['commit', '--quiet', '-m', 'initial']);
  });

  afterAll(() => rmSync(repoRoot, { recursive: true, force: true }));

  const change = { file: 'App.tsx', before: 'const a = 1;\nconst b = 2;\n', after: 'const a = 1;\nconst b = 3;\n' };
  const directory = () => path.join(repoRoot, 'app', 'src');

  it('produces a patch relative to the repository and leaves the working tree alone', () => {
    const result = buildPatch(directory(), [change]);
    expect(result.patch).toContain('--- a/app/src/App.tsx');
    expect(result.patch).toContain('-const b = 2;\n+const b = 3;');
    expect(result).toMatchObject({ branch: null, commit: null });
    expect(readFileSync(path.join(directory(), 'App.tsx'), 'utf8')).toBe(change.before);
    expect(git(['status', '--porcelain'])).toBe('');
    expect(git(['worktree', 'list']).trim().split('\n')).toHaveLength(1);
  });

  it('produces a patch that git accepts', () => {
    const { patch } = buildPatch(directory(), [change]);
    execFileSync('git', ['-C', repoRoot, 'apply', '--check', '-'], { input: patch });
  });

  it('can leave the change on a new branch as one commit, without switching to it', () => {
    const result = buildPatch(directory(), [change], { branch: 'notary/fix-test', message: 'fix: use three' });
    expect(result.branch).toBe('notary/fix-test');
    expect(git(['rev-parse', 'notary/fix-test']).trim()).toBe(result.commit);
    expect(git(['log', '-1', '--format=%s', 'notary/fix-test']).trim()).toBe('fix: use three');
    expect(git(['show', 'notary/fix-test:app/src/App.tsx'])).toBe(change.after);
    expect(git(['branch', '--show-current']).trim()).toBe('main');
    expect(git(['status', '--porcelain'])).toBe('');
  });

  it('refuses when the file has uncommitted changes', () => {
    expect(() => buildPatch(directory(), [{ ...change, before: 'something else\n' }])).toThrow(/uncommitted changes/);
  });

  it('refuses a file that is not committed, a no-op, and a branch without a message', () => {
    expect(() => buildPatch(directory(), [{ file: 'New.tsx', before: '', after: 'x' }])).toThrow(/not committed/);
    expect(() => buildPatch(directory(), [{ ...change, after: change.before }])).toThrow(PatchError);
    expect(() => buildPatch(directory(), [change], { branch: 'x' })).toThrow(/needs a commit message/);
  });

  it('refuses a folder that is not in a git repository', () => {
    const plain = mkdtempSync(path.join(tmpdir(), 'notary-plain-'));
    try {
      expect(() => buildPatch(plain, [change])).toThrow(/not inside a git repository/);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });
});
