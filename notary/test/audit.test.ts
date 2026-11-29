import { describe, expect, it } from 'vitest';
import { renderReport } from '../src/audit/render.ts';
import { runAudit } from '../src/audit/run.ts';
import type { AuditDeps, AuditOptions } from '../src/audit/run.ts';
import { decideVerdict } from '../src/audit/verdict.ts';
import type { FlagsmithAdmin } from '../src/flagsmith/admin.ts';
import { compareToControl } from '../src/stats/flagsmith.ts';
import type {
  ArmStats,
  Assignment,
  CheckResult,
  ConversionEvent,
  ExperimentInfo,
  ExposureEvent,
  ReportedResults,
} from '../src/types.ts';

const check = (id: string, status: CheckResult['status']): CheckResult => ({
  id,
  title: `Title of ${id}`,
  status,
  summary: `Summary of ${id}`,
  evidence: {},
});
const allPass = [check('assignment', 'pass'), check('certified', 'pass'), check('srm', 'pass')];

describe('decideVerdict', () => {
  it('is certifiable when Flagsmith names a winner and nothing failed', () => {
    expect(decideVerdict(['buy_now'], allPass)).toEqual({
      decision: 'certifiable',
      winners: ['buy_now'],
      disqualified: [],
      blockers: [],
      warnings: [],
    });
  });

  it('is no_winner when nothing failed and Flagsmith names no winner', () => {
    expect(decideVerdict([], allPass).decision).toBe('no_winner');
  });

  it('is blocked by any failed check, winner or not', () => {
    const checks = [check('assignment', 'fail'), check('certified', 'pass'), check('srm', 'pass')];
    const verdict = decideVerdict(['buy_now'], checks);
    expect(verdict.decision).toBe('blocked');
    expect(verdict.blockers).toEqual(['Failed: Title of assignment.']);
    expect(decideVerdict([], checks).decision).toBe('blocked');
  });

  it('is blocked when a required check was skipped or is missing', () => {
    const skipped = decideVerdict(['buy_now'], [check('assignment', 'pass'), check('certified', 'pass'), check('srm', 'skipped')]);
    expect(skipped.blockers).toEqual(['Could not be checked: Title of srm.']);
    const missing = decideVerdict(['buy_now'], [check('assignment', 'pass'), check('srm', 'pass')]);
    expect(missing.blockers).toEqual(['The "certified" check did not run.']);
  });

  it('does not block on a skipped optional check', () => {
    expect(decideVerdict(['buy_now'], [...allPass, check('guardrails', 'skipped')]).decision).toBe('certifiable');
  });

  it('rules out only the variants a failure concerns, and certifies a clean winner', () => {
    const breached: CheckResult = { ...check('guardrails', 'fail'), affects: ['ten_off'] };
    const verdict = decideVerdict(['free_shipping', 'ten_off'], [...allPass, breached]);
    expect(verdict.decision).toBe('certifiable');
    expect(verdict.winners).toEqual(['free_shipping']);
    expect(verdict.disqualified).toEqual([{ variant: 'ten_off', reason: 'Title of guardrails' }]);
    expect(verdict.blockers).toEqual([]);
  });

  it('is blocked when every variant Flagsmith calls a winner is ruled out', () => {
    const breached: CheckResult = { ...check('guardrails', 'fail'), affects: ['ten_off'] };
    const verdict = decideVerdict(['ten_off'], [...allPass, breached]);
    expect(verdict.decision).toBe('blocked');
    expect(verdict.winners).toEqual([]);
    expect(verdict.blockers).toEqual(['Every variant Flagsmith calls a winner is ruled out: ten_off.']);
  });

  it('is no_winner when a ruled-out variant was not winning anyway', () => {
    const breached: CheckResult = { ...check('guardrails', 'fail'), affects: ['ten_off'] };
    const verdict = decideVerdict([], [...allPass, breached]);
    expect(verdict.decision).toBe('no_winner');
    expect(verdict.disqualified).toHaveLength(1);
  });

  it('still blocks the whole experiment when another check fails as well', () => {
    const breached: CheckResult = { ...check('guardrails', 'fail'), affects: ['ten_off'] };
    const checks = [check('assignment', 'pass'), check('certified', 'pass'), check('srm', 'fail'), breached];
    const verdict = decideVerdict(['free_shipping', 'ten_off'], checks);
    expect(verdict.decision).toBe('blocked');
    expect(verdict.blockers).toEqual(['Failed: Title of srm.']);
  });

  it('lists warnings without blocking', () => {
    const verdict = decideVerdict(['buy_now'], [...allPass, check('falsewin', 'warn')]);
    expect(verdict.decision).toBe('certifiable');
    expect(verdict.warnings).toEqual(['falsewin']);
  });
});

// ---------------------------------------------------------------------------
// runAudit, wired together with in-memory stand-ins for Flagsmith.

const startedAt = new Date('2026-11-27T00:00:00Z');
const asOf = new Date('2026-11-27T06:00:00Z');
const at = (minutes: number) => new Date(startedAt.getTime() + minutes * 60_000);

const experiment: ExperimentInfo = {
  id: 7,
  name: 'checkout',
  hypothesis: '',
  status: 'running',
  environmentKey: 'env',
  featureId: 1,
  featureName: 'checkout_button',
  startedAt,
  endedAt: null,
  rolloutPercentage: 100,
  split: { control: 0.5, buy_now: 0.5 },
  optionIds: { buy_now: 11 },
  metrics: [
    {
      experimentMetricId: 1,
      metricId: 5,
      name: 'Purchase',
      event: 'purchase',
      aggregation: 'occurrence',
      direction: 'up',
      expectedDirection: 'increase',
      lowerIsBetter: false,
      isGuardrail: false,
    },
  ],
};

interface Shopper {
  id: string;
  assigned: string;
  reported: string;
  converted: boolean;
}

/** `users` shoppers per arm; the first `conversions` of each convert. */
function shoppers(arms: Record<string, { users: number; conversions: number }>): Shopper[] {
  return Object.entries(arms).flatMap(([variant, arm]) =>
    Array.from({ length: arm.users }, (_, i) => ({
      id: `${variant}_${i}`,
      assigned: variant,
      reported: variant,
      converted: i < arm.conversions,
    })),
  );
}

/** What Flagsmith would report: arms grouped by the variant each shopper REPORTED. */
function reportedFor(population: Shopper[]): ReportedResults {
  const arms: Record<string, ArmStats> = {};
  for (const shopper of population) {
    const arm = (arms[shopper.reported] ??= { n: 0, sum: 0, sumSquares: 0 });
    arm.n += 1;
    if (shopper.converted) {
      arm.sum += 1;
      arm.sumSquares += 1;
    }
  }
  const inference = { buy_now: compareToControl(arms.control!, arms.buy_now!) };
  return { asOf, isFinal: false, srmPValue: null, metrics: [{ metricId: 5, arms, inference }] };
}

function world(population: Shopper[], overrides: Partial<{ experiment: ExperimentInfo; reported: ReportedResults | null }> = {}) {
  const exposures: ExposureEvent[] = population.map((s) => ({ identifier: s.id, variant: s.reported, timestamp: at(10), traits: null }));
  const conversions: ConversionEvent[] = population
    .filter((s) => s.converted)
    .map((s) => ({ identifier: s.id, event: 'purchase', value: null, timestamp: at(20) }));
  const assigned = new Map(population.map((s) => [s.id, s.assigned]));
  const resolvedAt: number[] = [];
  const reported = overrides.reported === undefined ? reportedFor(population) : overrides.reported;
  const admin = {
    getExperiment: async () => overrides.experiment ?? experiment,
    getReportedResults: async () => reported,
    refreshResults: async () => ({ accepted: false as const, retryAfterSeconds: 120 }),
  } as unknown as FlagsmithAdmin;
  const deps: AuditDeps = {
    admin,
    store: { exposures: async () => exposures, conversions: async () => conversions },
    rolloutChanges: async () => [],
    resolverFor: (_experiment, rolloutPercentage) => {
      resolvedAt.push(rolloutPercentage);
      return {
        resolve: async (identifier: string): Promise<Assignment> => ({
          variant: assigned.get(identifier) ?? 'control',
          inExperiment: true,
        }),
        close: async () => {},
      };
    },
    now: () => new Date('2026-11-27T06:05:00Z'),
  };
  return { deps, resolvedAt };
}

const options: AuditOptions = { environmentKey: 'env', experimentId: 7, looks: 1, refresh: false };

describe('runAudit', () => {
  it('certifies a clean experiment with a real winner', async () => {
    const { deps } = world(shoppers({ control: { users: 500, conversions: 50 }, buy_now: { users: 500, conversions: 100 } }));
    const report = await runAudit(deps, options);
    expect(report.verdict).toMatchObject({ decision: 'certifiable', winners: ['buy_now'], blockers: [] });
    expect(report.checks.map((c) => [c.id, c.status])).toEqual([
      ['assignment', 'pass'],
      ['certified', 'pass'],
      ['srm', 'pass'],
      ['quarantine', 'pass'],
      ['multiplicity', 'pass'],
      ['guardrails', 'skipped'],
      ['falsewin', 'pass'],
      ['fragility', 'pass'],
    ]);
    expect(report.experiment.optionIds).toEqual({ buy_now: 11 });
    expect(report.reported?.asOf).toBe(asOf.toISOString());
  });

  it('reports no winner for a clean experiment with no difference', async () => {
    const { deps } = world(shoppers({ control: { users: 500, conversions: 50 }, buy_now: { users: 500, conversions: 52 } }));
    expect((await runAudit(deps, options)).verdict.decision).toBe('no_winner');
  });

  it('blocks a false win caused by misreported shoppers', async () => {
    // No real difference among ordinary shoppers; 160 keen shoppers (half convert)
    // are all reported as buy_now although 80 of them were assigned control.
    const population = shoppers({ control: { users: 300, conversions: 24 }, buy_now: { users: 300, conversions: 24 } });
    for (let i = 0; i < 160; i++) {
      population.push({ id: `keen_${i}`, assigned: i % 2 === 0 ? 'control' : 'buy_now', reported: 'buy_now', converted: i % 4 < 2 });
    }
    const { deps } = world(population);
    const report = await runAudit(deps, options);
    const status = Object.fromEntries(report.checks.map((c) => [c.id, c.status]));
    expect(report.verdict.decision).toBe('blocked');
    expect(report.verdict.winners).toEqual(['buy_now']); // what Flagsmith claims
    expect(status.assignment).toBe('fail');
    expect(status.certified).toBe('fail');
    expect(status.srm).toBe('fail');
  });

  it('judges identities exposed before a rollout was lowered against the earlier rollout', async () => {
    const { deps, resolvedAt } = world(
      shoppers({ control: { users: 500, conversions: 50 }, buy_now: { users: 500, conversions: 100 } }),
      { experiment: { ...experiment, rolloutPercentage: 20 } },
    );
    deps.rolloutChanges = async () => [
      { at: at(-5), percentage: 100 },
      { at: at(60), percentage: 20 },
    ];
    const report = await runAudit(deps, options);
    expect(resolvedAt).toEqual([100]);
    expect(report.experiment.maxRolloutPercentage).toBe(100);
    expect(report.notes.join(' ')).toContain('rollout in effect when it was first exposed');
  });

  it('judges identities exposed after a rollout was lowered against the lower rollout', async () => {
    // Every shopper is exposed at minute 10; the rollout dropped to 20% at minute 2.
    const { deps, resolvedAt } = world(
      shoppers({ control: { users: 500, conversions: 50 }, buy_now: { users: 500, conversions: 100 } }),
      { experiment: { ...experiment, rolloutPercentage: 20 } },
    );
    deps.rolloutChanges = async () => [
      { at: at(-5), percentage: 100 },
      { at: at(2), percentage: 20 },
    ];
    await runAudit(deps, options);
    expect(resolvedAt).toEqual([20]);
  });

  it('says so when a refresh is refused and uses the existing results', async () => {
    const { deps } = world(shoppers({ control: { users: 500, conversions: 50 }, buy_now: { users: 500, conversions: 100 } }));
    const report = await runAudit(deps, { ...options, refresh: true });
    expect(report.notes.join(' ')).toContain('refused a results refresh');
    expect(report.notes.join(' ')).toContain('120 seconds');
    expect(report.verdict.decision).toBe('certifiable');
  });

  it('runs no checks and blocks when Flagsmith has no results', async () => {
    const { deps } = world(shoppers({ control: { users: 10, conversions: 1 }, buy_now: { users: 10, conversions: 1 } }), { reported: null });
    const report = await runAudit(deps, options);
    expect(report.checks).toEqual([]);
    expect(report.verdict.decision).toBe('blocked');
    expect(report.notes).toContain('Flagsmith has not computed results for this experiment.');
  });

  it('runs no checks on a completed experiment, whose rollout no longer exists', async () => {
    const { deps } = world(
      shoppers({ control: { users: 500, conversions: 50 }, buy_now: { users: 500, conversions: 100 } }),
      { experiment: { ...experiment, status: 'completed' } },
    );
    const report = await runAudit(deps, options);
    expect(report.checks).toEqual([]);
    expect(report.verdict.decision).toBe('blocked');
    expect(report.notes.join(' ')).toContain('completed');
  });
});

describe('renderReport', () => {
  it('prints the reported numbers, every check and the verdict', async () => {
    const { deps } = world(shoppers({ control: { users: 500, conversions: 50 }, buy_now: { users: 500, conversions: 100 } }));
    const text = renderReport(await runAudit(deps, options));
    expect(text).toContain('Notary audit of experiment 7 "checkout" (running)');
    expect(text).toMatch(/buy_now\s+500 users\s+20\.0%\s+chance to win 99\.9% \(winning\)/);
    expect(text).toMatch(/control\s+500 users\s+10\.0%/);
    expect(text).toContain('[PASS] Reported variants match Flagsmith bucketing');
    expect(text).toContain('[SKIP] Guardrails');
    expect(text).toContain('Verdict: CERTIFIABLE');
    expect(text).toContain('Winner that can be approved: buy_now');
  });

  it('names the variants that were ruled out and the ones that can still be approved', async () => {
    const { deps } = world(shoppers({ control: { users: 500, conversions: 50 }, buy_now: { users: 500, conversions: 100 } }));
    const report = await runAudit(deps, options);
    report.verdict = { ...report.verdict, disqualified: [{ variant: 'one_click', reason: 'Guardrails' }] };
    const text = renderReport(report);
    expect(text).toContain('Verdict: CERTIFIABLE for buy_now: no check failed for it.');
    expect(text).toContain('Ruled out: one_click (failed: Guardrails).');
    expect(text).toContain('Winner that can be approved: buy_now');
  });

  it('lists the blockers when the result cannot be trusted', async () => {
    const { deps } = world(shoppers({ control: { users: 10, conversions: 1 }, buy_now: { users: 10, conversions: 1 } }), { reported: null });
    const text = renderReport(await runAudit(deps, options));
    expect(text).toContain("Verdict: DON'T SHIP");
    expect(text).toContain('(none could run)');
    expect(text).toContain('The "assignment" check did not run.');
  });
});
