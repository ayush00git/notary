import { describe, expect, it } from 'vitest';
import { assignmentCheck, groupExposures, mismatchFlow } from '../src/checks/assignment.ts';
import type { Assignment, ExperimentInfo, ExposureEvent, VariantResolver } from '../src/types.ts';

const experiment: ExperimentInfo = {
  id: 1,
  name: 'checkout',
  hypothesis: '',
  status: 'running',
  environmentKey: 'env',
  featureId: 1,
  featureName: 'checkout',
  startedAt: new Date('2026-11-27T00:00:00Z'),
  endedAt: null,
  rolloutPercentage: 100,
  split: { control: 0.5, buy_now: 0.5 },
  optionIds: { buy_now: 10 },
  metrics: [],
};

const t0 = new Date('2026-11-27T01:00:00Z').getTime();

function exposure(identifier: string, variant: string | null, offsetMs = 0, traits: Record<string, unknown> | null = null): ExposureEvent {
  return { identifier, variant, timestamp: new Date(t0 + offsetMs), traits };
}

/** Resolver backed by a fixed table; anything not listed is control and enrolled. */
function fakeResolver(table: Record<string, Assignment> = {}): VariantResolver & { calls: { id: string; traits: unknown }[] } {
  const calls: { id: string; traits: unknown }[] = [];
  return {
    calls,
    async resolve(id, traits) {
      calls.push({ id, traits });
      return table[id] ?? { variant: 'control', inExperiment: true };
    },
  };
}

/** n identities that report control and resolve to control. */
function okExposures(n: number): ExposureEvent[] {
  return Array.from({ length: n }, (_, i) => exposure(`ok_${i}`, 'control'));
}

describe('assignmentCheck classes', () => {
  it('classifies every kind of identity', async () => {
    const resolver = fakeResolver({
      mismatch: { variant: 'control', inExperiment: true },
      outside: { variant: 'control', inExperiment: false },
      good_variant: { variant: 'buy_now', inExperiment: true },
    });
    const { verdicts, excluded, reassigned } = await assignmentCheck({
      experiment,
      resolver,
      exposures: [
        exposure('ok', 'control'),
        exposure('good_variant', 'buy_now'),
        exposure('mismatch', 'buy_now'),
        exposure('multi', 'control'),
        exposure('multi', 'buy_now', 1000),
        exposure('outside', 'control'),
        exposure('unknown', 'free_shipping'),
        exposure('none', null),
      ],
    });
    const classes = Object.fromEntries([...verdicts].map(([id, v]) => [id, v.class]));
    expect(classes).toEqual({
      ok: 'ok',
      good_variant: 'ok',
      mismatch: 'mismatch',
      multi: 'multi_value',
      outside: 'not_enrolled',
      unknown: 'unknown_variant',
      none: 'no_variant',
    });
    expect([...excluded].sort()).toEqual(['mismatch', 'none', 'outside', 'unknown']);
    // A mismatch moves to its assignment; so does an enrolled identity that reported
    // several variants, which Flagsmith drops (the fake resolver assigns it control).
    expect([...reassigned].sort()).toEqual([['mismatch', 'control'], ['multi', 'control']]);
  });

  it('treats null next to a real key as two values, as Flagsmith does', async () => {
    const { verdicts } = await assignmentCheck({
      experiment,
      resolver: fakeResolver(),
      exposures: [exposure('a', 'control'), exposure('a', null, 10)],
    });
    expect(verdicts.get('a')?.class).toBe('multi_value');
  });

  it('resolves identities whose report is a single known variant, or several', async () => {
    const resolver = fakeResolver();
    await assignmentCheck({
      experiment,
      resolver,
      exposures: [exposure('a', 'control'), exposure('b', null), exposure('c', 'nope'), exposure('d', 'control'), exposure('d', 'buy_now')],
    });
    expect(resolver.calls.map((c) => c.id).sort()).toEqual(['a', 'd']);
  });

  it('resolves with the traits stored on the first exposure', async () => {
    const resolver = fakeResolver();
    await assignmentCheck({
      experiment,
      resolver,
      exposures: [exposure('a', 'control', 5000, { plan: 'late' }), exposure('a', 'control', 0, { plan: 'first' })],
    });
    expect(resolver.calls).toEqual([{ id: 'a', traits: { plan: 'first' } }]);
  });
});

describe('assignmentCheck status', () => {
  it('passes when everything matches', async () => {
    const { result } = await assignmentCheck({ experiment, resolver: fakeResolver(), exposures: okExposures(10) });
    expect(result.status).toBe('pass');
    expect(result.id).toBe('assignment');
  });

  it('passes when the only problem is identities Flagsmith quarantines', async () => {
    const { result, excluded } = await assignmentCheck({
      experiment,
      resolver: fakeResolver(),
      exposures: [...okExposures(10), exposure('multi', 'control'), exposure('multi', 'buy_now', 1)],
    });
    expect(result.status).toBe('pass');
    expect(excluded.size).toBe(0);
    expect(result.summary).toContain('Flagsmith leaves them out');
  });

  it('warns just below the fail share and fails exactly at it', async () => {
    const bad = { forged: { variant: 'control', inExperiment: true } };
    // 1 untrusted of 101 identities is 0.99%: below the default 1%.
    const below = await assignmentCheck({
      experiment,
      resolver: fakeResolver(bad),
      exposures: [...okExposures(100), exposure('forged', 'buy_now')],
    });
    expect(below.result.status).toBe('warn');
    // 1 of 100 is exactly 1%.
    const at = await assignmentCheck({
      experiment,
      resolver: fakeResolver(bad),
      exposures: [...okExposures(99), exposure('forged', 'buy_now')],
    });
    expect(at.result.status).toBe('fail');
    expect(at.result.evidence.untrustedShare).toBeCloseTo(0.01, 12);
  });

  it('honours a custom fail share', async () => {
    const { result } = await assignmentCheck({
      experiment,
      resolver: fakeResolver({ forged: { variant: 'control', inExperiment: true } }),
      exposures: [...okExposures(9), exposure('forged', 'buy_now')],
      failShare: 0.2,
    });
    expect(result.status).toBe('warn');
  });

  it('reports which arm gained the mismatched identities', async () => {
    const table: Record<string, Assignment> = {};
    const forged = Array.from({ length: 5 }, (_, i) => {
      table[`forged_${i}`] = { variant: 'control', inExperiment: true };
      return exposure(`forged_${i}`, 'buy_now');
    });
    const { result } = await assignmentCheck({ experiment, resolver: fakeResolver(table), exposures: [...okExposures(5), ...forged] });
    expect(result.status).toBe('fail');
    expect(result.evidence.mismatchFlow).toEqual({ buy_now: { gained: 5, lost: 0 }, control: { gained: 0, lost: 5 } });
    expect(result.summary).toContain('5 of 5 mismatches were counted in "buy_now"');
    expect(result.evidence.sample).toHaveLength(5);
  });

  it('respects the concurrency limit', async () => {
    let inFlight = 0;
    let peak = 0;
    const resolver: VariantResolver = {
      async resolve() {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 2));
        inFlight -= 1;
        return { variant: 'control', inExperiment: true };
      },
    };
    await assignmentCheck({ experiment, resolver, exposures: okExposures(20), concurrency: 3 });
    expect(peak).toBe(3);
  });
});

describe('helpers', () => {
  it('groupExposures keeps distinct variants in first-seen order', () => {
    const groups = groupExposures([exposure('a', 'buy_now', 20), exposure('a', 'control', 10), exposure('a', 'control', 30)]);
    expect(groups).toEqual([{ identifier: 'a', reported: ['control', 'buy_now'], firstTraits: null }]);
  });

  it('mismatchFlow ignores non-mismatches', () => {
    expect(mismatchFlow([{ identifier: 'a', class: 'ok', reported: ['control'] }])).toEqual({});
  });
});

describe('assignmentCheck and quarantined identities', () => {
  it('does not reassign a quarantined identity that is outside the experiment', async () => {
    const { reassigned, verdicts } = await assignmentCheck({
      experiment,
      resolver: fakeResolver({ multi: { variant: 'control', inExperiment: false } }),
      exposures: [exposure('multi', 'control'), exposure('multi', 'buy_now', 1)],
    });
    expect(verdicts.get('multi')?.class).toBe('multi_value');
    expect(reassigned.size).toBe(0);
  });
});
