import { describe, expect, it } from 'vitest';
import type { IdentityVerdict } from '../src/checks/assignment.ts';
import { fisherExactTwoSided, quarantineCheck } from '../src/checks/quarantine.ts';
import type { ConversionEvent, ExposureEvent } from '../src/types.ts';

const t0 = new Date('2026-11-27T00:00:00Z').getTime();
const at = (s: number) => new Date(t0 + s * 1000);
const window = { from: at(0), to: at(100_000) };
const primary = { event: 'purchase', name: 'purchase' };

function population(spec: { quarantined: [number, number]; others: [number, number] }) {
  const exposures: ExposureEvent[] = [];
  const conversions: ConversionEvent[] = [];
  const verdicts = new Map<string, IdentityVerdict>();
  const add = (prefix: string, n: number, converters: number, multi: boolean) => {
    for (let i = 0; i < n; i++) {
      const id = `${prefix}${i}`;
      exposures.push({ identifier: id, variant: 'buy_now', timestamp: at(10), traits: null });
      if (multi) exposures.push({ identifier: id, variant: 'control', timestamp: at(20), traits: null });
      if (i < converters) conversions.push({ identifier: id, event: 'purchase', value: null, timestamp: at(30) });
      verdicts.set(id, {
        identifier: id,
        class: multi ? 'multi_value' : 'ok',
        reported: multi ? ['buy_now', 'control'] : ['buy_now'],
        recomputed: { variant: multi ? 'control' : 'buy_now', inExperiment: true },
      });
    }
  };
  add('q', ...spec.quarantined, true);
  add('o', ...spec.others, false);
  return { primary, exposures, conversions, verdicts, window };
}

describe('fisherExactTwoSided', () => {
  it('matches known values', () => {
    // R: fisher.test(matrix(c(1, 9, 11, 3), 2))$p.value = 0.002759456
    expect(fisherExactTwoSided(1, 9, 11, 3)).toBeCloseTo(0.002759456, 6);
    // A table with no association has p = 1.
    expect(fisherExactTwoSided(5, 5, 5, 5)).toBeCloseTo(1, 9);
  });
});

describe('quarantineCheck', () => {
  it('passes when nobody is quarantined', () => {
    const result = quarantineCheck(population({ quarantined: [0, 0], others: [100, 10] }));
    expect(result.status).toBe('pass');
    expect(result.evidence.quarantined).toBe(0);
  });

  it('passes when the quarantined identities convert like everyone else', () => {
    const result = quarantineCheck(population({ quarantined: [40, 4], others: [500, 50] }));
    expect(result.status).toBe('pass');
  });

  it('fails when the quarantined identities are mostly converters', () => {
    // The fallback-bug pattern: 27 of 58 quarantined converted, against about 6% of the rest.
    const result = quarantineCheck(population({ quarantined: [58, 27], others: [542, 30] }));
    expect(result.status).toBe('fail');
    expect(result.evidence.quarantinedByAssignedArm).toEqual({ control: 58 });
    expect(result.evidence.pValue as number).toBeLessThan(0.001);
  });

  it('ignores conversions before the first exposure', () => {
    const input = population({ quarantined: [20, 0], others: [200, 20] });
    for (let i = 0; i < 20; i++) input.conversions.push({ identifier: `q${i}`, event: 'purchase', value: null, timestamp: at(5) });
    expect(quarantineCheck(input).evidence.quarantinedConverted).toBe(0);
  });
});
