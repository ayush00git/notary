import { describe, expect, it } from 'vitest';
import { countingCheck, deliveryCheck, evaluateKnownAnswer, recoveryCheck } from '../src/certify/evaluate.ts';
import type { KnownAnswerInput } from '../src/certify/evaluate.ts';
import { evenShare } from '../src/certify/knownAnswer.ts';
import { ledgerTotals, parseLedger } from '../src/certify/ledger.ts';
import type { Ledger } from '../src/certify/ledger.ts';
import { compareToControl } from '../src/stats/flagsmith.ts';
import type { ArmStats, ConversionEvent, ExposureEvent, MetricInfo, ReportedResults } from '../src/types.ts';

const metric: MetricInfo = {
  experimentMetricId: 1,
  metricId: 9,
  name: 'Purchase',
  event: 'purchase',
  aggregation: 'occurrence',
  direction: 'up',
  expectedDirection: 'increase',
  lowerIsBetter: false,
  isGuardrail: false,
};
const at = new Date('2026-11-27T00:00:00Z');

/** A ledger with `users` per arm, the first `conversions` of each arm converting. */
function makeLedger(arms: Record<string, { users: number; conversions: number }>): Ledger {
  const users = Object.entries(arms).flatMap(([variant, arm]) =>
    Array.from({ length: arm.users }, (_, i) => ({
      identifier: `${variant}_${i}`,
      variant,
      converted: i < arm.conversions,
    })),
  );
  return { users };
}

/** What a faultless pipeline would have stored and reported for a ledger. */
function faultless(ledger: Ledger, planted: Record<string, number>): KnownAnswerInput {
  const exposures: ExposureEvent[] = ledger.users.map((u) => ({
    identifier: u.identifier,
    variant: u.variant,
    timestamp: at,
    traits: null,
  }));
  const conversions: ConversionEvent[] = ledger.users
    .filter((u) => u.converted)
    .map((u) => ({ identifier: u.identifier, event: 'purchase', value: null, timestamp: at }));
  const arms: Record<string, ArmStats> = {};
  for (const [variant, totals] of Object.entries(ledgerTotals(ledger))) {
    arms[variant] = { n: totals.users, sum: totals.conversions, sumSquares: totals.conversions };
  }
  const inference = Object.fromEntries(
    Object.keys(arms)
      .filter((variant) => variant !== 'control')
      .map((variant) => [variant, compareToControl(arms.control!, arms[variant]!)]),
  );
  const reported: ReportedResults = { asOf: at, isFinal: false, srmPValue: null, metrics: [{ metricId: 9, arms, inference }] };
  return { planted, ledger, metric, exposures, conversions, reported };
}

describe('ledger', () => {
  it('totals users and conversions per variant', () => {
    const ledger = makeLedger({ control: { users: 3, conversions: 1 }, buy_now: { users: 2, conversions: 2 } });
    expect(ledgerTotals(ledger)).toEqual({
      control: { users: 3, conversions: 1 },
      buy_now: { users: 2, conversions: 2 },
    });
  });

  it('accepts a well-formed external ledger and drops extra fields', () => {
    const parsed = parseLedger({ users: [{ identifier: 'u1', variant: 'control', converted: false, extra: 1 }] });
    expect(parsed.users).toEqual([{ identifier: 'u1', variant: 'control', converted: false }]);
  });

  it('rejects malformed entries and duplicate users', () => {
    expect(() => parseLedger(null)).toThrow(/users/);
    expect(() => parseLedger({ users: [{ identifier: 'u1', variant: 'control' }] })).toThrow(/user 0/);
    expect(() =>
      parseLedger({
        users: [
          { identifier: 'u1', variant: 'control', converted: false },
          { identifier: 'u1', variant: 'buy_now', converted: true },
        ],
      }),
    ).toThrow(/more than once/);
  });
});

describe('deliveryCheck', () => {
  const ledger = makeLedger({ control: { users: 200, conversions: 20 }, buy_now: { users: 200, conversions: 20 } });
  const planted = { control: 0.1, buy_now: 0.1 };

  it('passes when everything sent is stored', () => {
    const result = deliveryCheck(faultless(ledger, planted));
    expect(result.status).toBe('pass');
    expect(result.summary).toContain('All 400 exposures and 40 conversions');
  });

  it('fails when conversions are lost', () => {
    const input = faultless(ledger, planted);
    input.conversions = input.conversions.slice(3);
    const result = deliveryCheck(input);
    expect(result.status).toBe('fail');
    expect(result.evidence.lostConversions).toBe(3);
    expect(result.summary).toContain('3 of 40 conversions never arrived');
  });

  it('warns on a loss below the failure threshold', () => {
    const input = faultless(ledger, planted);
    input.exposures = input.exposures.slice(1);
    const result = deliveryCheck(input);
    expect(result.status).toBe('warn');
    expect(result.evidence.lostExposures).toBe(1);
  });

  it('flags an exposure stored with a different variant than the user saw', () => {
    const input = faultless(ledger, planted);
    for (let i = 0; i < 10; i++) input.exposures[i] = { ...input.exposures[i]!, variant: 'buy_now' };
    const result = deliveryCheck(input);
    expect(result.status).toBe('fail');
    expect(result.evidence.alteredExposures).toBe(10);
  });

  it('warns about stored identities that were not part of the run', () => {
    const input = faultless(ledger, planted);
    input.exposures.push({ identifier: 'stranger', variant: 'control', timestamp: at, traits: null });
    const result = deliveryCheck(input);
    expect(result.status).toBe('warn');
    expect(result.evidence.unexpectedIdentities).toBe(1);
  });

  it('ignores conversions for other events', () => {
    const input = faultless(ledger, planted);
    input.conversions = input.conversions.map((c) => ({ ...c, event: 'something_else' }));
    expect(deliveryCheck(input).evidence.lostConversions).toBe(40);
  });
});

describe('countingCheck', () => {
  const ledger = makeLedger({ control: { users: 200, conversions: 20 }, buy_now: { users: 200, conversions: 30 } });
  const planted = { control: 0.1, buy_now: 0.15 };

  it('passes when the reported totals equal the ledger', () => {
    expect(countingCheck(faultless(ledger, planted)).status).toBe('pass');
  });

  it('fails and names the variant whose totals differ', () => {
    const input = faultless(ledger, planted);
    input.reported!.metrics[0]!.arms.buy_now = { n: 200, sum: 27, sumSquares: 27 };
    const result = countingCheck(input);
    expect(result.status).toBe('fail');
    expect(result.summary).toContain('buy_now');
    expect(result.evidence.differences).toEqual({
      buy_now: { sent: { users: 200, conversions: 30 }, reported: { users: 200, conversions: 27 } },
    });
  });

  it('fails when Flagsmith reported an arm nobody was sent to', () => {
    const input = faultless(ledger, planted);
    input.reported!.metrics[0]!.arms.ghost = { n: 5, sum: 0, sumSquares: 0 };
    expect(countingCheck(input).status).toBe('fail');
  });

  it('fails when there are no results at all', () => {
    expect(countingCheck({ ...faultless(ledger, planted), reported: null }).status).toBe('fail');
  });
});

describe('recoveryCheck', () => {
  it('passes a no-difference run that shows no winner', () => {
    const ledger = makeLedger({ control: { users: 500, conversions: 50 }, buy_now: { users: 500, conversions: 52 } });
    expect(recoveryCheck(faultless(ledger, { control: 0.1, buy_now: 0.1 })).status).toBe('pass');
  });

  it('warns when a no-difference run is declared a winner', () => {
    const ledger = makeLedger({ control: { users: 500, conversions: 40 }, buy_now: { users: 500, conversions: 70 } });
    const result = recoveryCheck(faultless(ledger, { control: 0.1, buy_now: 0.1 }));
    expect(result.status).toBe('warn');
    expect(result.summary).toContain('declared a winner');
  });

  it('warns when a no-difference run is declared a loser', () => {
    const ledger = makeLedger({ control: { users: 500, conversions: 70 }, buy_now: { users: 500, conversions: 40 } });
    expect(recoveryCheck(faultless(ledger, { control: 0.1, buy_now: 0.1 })).summary).toContain('declared a loser');
  });

  it('passes when the planted lift is inside the reported interval', () => {
    // Planted +100%; this sample shows +90%, well inside its interval.
    const ledger = makeLedger({ control: { users: 500, conversions: 50 }, buy_now: { users: 500, conversions: 95 } });
    expect(recoveryCheck(faultless(ledger, { control: 0.1, buy_now: 0.2 })).status).toBe('pass');
  });

  it('warns when the planted lift is outside the reported interval', () => {
    // Planted +100%, but the sample shows no difference at all.
    const ledger = makeLedger({ control: { users: 2000, conversions: 200 }, buy_now: { users: 2000, conversions: 200 } });
    const result = recoveryCheck(faultless(ledger, { control: 0.1, buy_now: 0.2 }));
    expect(result.status).toBe('warn');
    expect(result.summary).toContain('outside Flagsmith\'s 95% interval');
  });

  it('is skipped when Flagsmith withholds every verdict', () => {
    const ledger = makeLedger({ control: { users: 500, conversions: 50 }, buy_now: { users: 500, conversions: 52 } });
    const input = faultless(ledger, { control: 0.1, buy_now: 0.1 });
    input.reported!.metrics[0]!.inference.buy_now = null;
    expect(recoveryCheck(input).status).toBe('skipped');
  });
});

describe('evaluateKnownAnswer', () => {
  it('returns the three checks in a fixed order', () => {
    const ledger = makeLedger({ control: { users: 500, conversions: 50 }, buy_now: { users: 500, conversions: 52 } });
    const ids = evaluateKnownAnswer(faultless(ledger, { control: 0.1, buy_now: 0.1 })).map((c) => c.id);
    expect(ids).toEqual(['known-answer.delivery', 'known-answer.counting', 'known-answer.recovery']);
  });
});

describe('evenShare', () => {
  it('splits evenly and leaves the rounding remainder to control', () => {
    expect(evenShare(['a'])).toBe(50);
    expect(evenShare(['a', 'b'])).toBe(33.33);
    expect(evenShare(['a', 'b', 'c'])).toBe(25);
  });
});
