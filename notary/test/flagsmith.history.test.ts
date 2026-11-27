import { describe, expect, it } from 'vitest';
import { rolloutSegmentName, withRolloutPercentage } from '../src/flagsmith/engine.ts';
import { maxRolloutSince, parseRolloutLog, rolloutAt, ROLLOUT_GRACE_MS } from '../src/flagsmith/history.ts';

describe('parseRolloutLog', () => {
  it('reads the percentage from a real audit log line', () => {
    expect(parseRolloutLog("Experiment 'Notary known-answer aa mwxwxwp8' rollout set to 50.0% of all identities")).toBe(50);
    expect(parseRolloutLog("Experiment 'x' rollout set to 100.0% of all identities")).toBe(100);
    expect(parseRolloutLog("Experiment 'x' rollout set to 12.5% of identities in segment beta")).toBe(12.5);
  });

  it('returns null for other log lines', () => {
    expect(parseRolloutLog("Experiment 'x' created for environment Development")).toBeNull();
    expect(parseRolloutLog("Experiment 'x' running for environment Development")).toBeNull();
    expect(parseRolloutLog("Experiment 'x' rollout set to 250% of all identities")).toBeNull();
  });
});

describe('maxRolloutSince', () => {
  const start = new Date('2026-11-27T00:00:00Z');
  const at = (minutes: number) => new Date(start.getTime() + minutes * 60_000);

  it('falls back to the current rollout when there is no history', () => {
    expect(maxRolloutSince([], start, 40)).toBe(40);
  });

  it('counts the value in effect when the experiment started', () => {
    // Set to 100% at creation, lowered to 50% an hour in.
    const history = [
      { at: at(-1), percentage: 100 },
      { at: at(60), percentage: 50 },
    ];
    expect(maxRolloutSince(history, start, 50)).toBe(100);
  });

  it('ignores a higher value that was replaced before the start', () => {
    const history = [
      { at: at(-30), percentage: 100 },
      { at: at(-10), percentage: 20 },
      { at: at(60), percentage: 40 },
    ];
    expect(maxRolloutSince(history, start, 40)).toBe(40);
  });

  it('finds a peak in the middle of the run', () => {
    const history = [
      { at: at(-1), percentage: 10 },
      { at: at(30), percentage: 80 },
      { at: at(90), percentage: 25 },
    ];
    expect(maxRolloutSince(history, start, 25)).toBe(80);
  });

  it('does not depend on the order of the history', () => {
    const history = [
      { at: at(60), percentage: 50 },
      { at: at(-1), percentage: 100 },
    ];
    expect(maxRolloutSince(history, start, 50)).toBe(100);
  });
});

describe('rolloutAt', () => {
  const start = new Date('2026-11-27T00:00:00Z');
  const at = (minutes: number) => new Date(start.getTime() + minutes * 60_000);
  // 100% from the start, lowered to 10% an hour in, raised to 40% at two hours.
  const history = [
    { at: at(0), percentage: 100 },
    { at: at(60), percentage: 10 },
    { at: at(120), percentage: 40 },
  ];

  it('gives the rollout in effect at that moment', () => {
    expect(rolloutAt(history, at(30), 40)).toBe(100);
    expect(rolloutAt(history, at(90), 40)).toBe(10);
    expect(rolloutAt(history, at(150), 40)).toBe(40);
  });

  it('still accepts the earlier, higher rollout just after it was lowered', () => {
    expect(ROLLOUT_GRACE_MS).toBe(60_000);
    expect(rolloutAt(history, new Date(at(60).getTime() + 30_000), 40)).toBe(100);
    expect(rolloutAt(history, new Date(at(60).getTime() + 61_000), 40)).toBe(10);
  });

  it('uses the new, higher rollout as soon as it was raised', () => {
    expect(rolloutAt(history, new Date(at(120).getTime() + 1_000), 40)).toBe(40);
  });

  it('falls back to the current rollout when the history does not reach back that far', () => {
    expect(rolloutAt(history, at(-30), 40)).toBe(40);
    expect(rolloutAt([], at(30), 25)).toBe(25);
  });

  it('does not depend on the order of the history', () => {
    expect(rolloutAt([...history].reverse(), at(90), 40)).toBe(10);
  });
});

describe('withRolloutPercentage', () => {
  // Shape taken from a real environment document.
  const document = {
    id: 1,
    project: {
      segments: [
        {
          id: 2,
          name: 'experiment-2-rollout',
          rules: [{ type: 'ALL', rules: [], conditions: [{ operator: 'PERCENTAGE_SPLIT', value: '50.0', property_: '$.identity.key' }] }],
        },
        {
          id: 3,
          name: 'experiment-3-rollout',
          rules: [{ type: 'ALL', rules: [], conditions: [{ operator: 'PERCENTAGE_SPLIT', value: '30.0', property_: '$.identity.key' }] }],
        },
        {
          id: 9,
          name: 'beta users',
          rules: [{ type: 'ALL', rules: [], conditions: [{ operator: 'EQUAL', value: 'beta', property_: 'plan' }] }],
        },
      ],
    },
  };

  it('names the rollout segment the way Flagsmith does', () => {
    expect(rolloutSegmentName(2)).toBe('experiment-2-rollout');
  });

  it('changes only the named experiment and leaves the original untouched', () => {
    const patched = withRolloutPercentage(document, 2, 100);
    expect(patched.project.segments[0]?.rules[0]?.conditions[0]?.value).toBe('100');
    expect(patched.project.segments[1]).toEqual(document.project.segments[1]);
    expect(patched.project.segments[2]).toEqual(document.project.segments[2]);
    expect(document.project.segments[0]?.rules[0]?.conditions[0]?.value).toBe('50.0');
  });

  it('reaches a percentage split inside nested rules and keeps audience conditions', () => {
    const nested = {
      project: {
        segments: [
          {
            name: 'experiment-5-rollout',
            rules: [
              {
                type: 'ALL',
                conditions: [{ operator: 'EQUAL', value: 'pro', property_: 'plan' }],
                rules: [{ type: 'ALL', conditions: [{ operator: 'PERCENTAGE_SPLIT', value: '10', property_: '$.identity.key' }] }],
              },
            ],
          },
        ],
      },
    };
    const patched = withRolloutPercentage(nested, 5, 40);
    expect(patched.project.segments[0]?.rules[0]?.rules[0]?.conditions[0]?.value).toBe('40');
    expect(patched.project.segments[0]?.rules[0]?.conditions[0]).toEqual({ operator: 'EQUAL', value: 'pro', property_: 'plan' });
  });

  it('returns an equal document when the experiment has no rollout segment', () => {
    expect(withRolloutPercentage(document, 99, 100)).toEqual(document);
  });
});
