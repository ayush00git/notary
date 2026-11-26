import { describe, expect, it } from 'vitest';
import { createRng } from '../src/stats/random.ts';

function moments(draw: () => number, count: number) {
  let sum = 0;
  let sumSquares = 0;
  for (let i = 0; i < count; i++) {
    const x = draw();
    sum += x;
    sumSquares += x * x;
  }
  const mean = sum / count;
  return { mean, variance: sumSquares / count - mean * mean };
}

describe('createRng', () => {
  it('is deterministic for a seed and differs across seeds', () => {
    const a = createRng(42);
    const b = createRng(42);
    const c = createRng(43);
    const first = [a.uniform(), a.uniform(), a.uniform()];
    expect([b.uniform(), b.uniform(), b.uniform()]).toEqual(first);
    expect(c.uniform()).not.toBe(first[0]);
  });

  it('matches the reference mulberry32 output for seed 1', () => {
    // Pins the published mulberry32 algorithm; a change here changes every simulation.
    expect(createRng(1).uniform()).toBeCloseTo(0.6270739405881613, 15);
  });

  it('draws uniforms in [0, 1) with mean 1/2 and variance 1/12', () => {
    const rng = createRng(3);
    const { mean, variance } = moments(rng.uniform, 200_000);
    expect(mean).toBeCloseTo(0.5, 2);
    expect(variance).toBeCloseTo(1 / 12, 3);
  });

  it('draws standard normals with mean 0, variance 1 and the right tail', () => {
    const rng = createRng(4);
    const draws = Array.from({ length: 200_000 }, rng.normal);
    const { mean, variance } = moments(() => draws.pop()!, 100_000);
    expect(mean).toBeCloseTo(0, 2);
    expect(variance).toBeCloseTo(1, 1);
    // P(Z > 1.96) = 0.025 for the 100,000 draws still in the array.
    expect(draws.filter((z) => z > 1.959963984540054).length / draws.length).toBeCloseTo(0.025, 2);
  });

  it.each([
    [100, 0.1],
    [1000, 0.5],
    [10, 0.9],
    [50_000, 0.3], // large enough that (1-p)^n underflows without chunking
  ])('draws binomial(%i, %f) with mean np and variance np(1-p)', (n, p) => {
    const rng = createRng(5);
    const { mean, variance } = moments(() => rng.binomial(n, p), 20_000);
    expect(mean / (n * p)).toBeCloseTo(1, 2);
    expect(variance / (n * p * (1 - p))).toBeCloseTo(1, 1);
  });

  it('handles the binomial edge cases exactly', () => {
    const rng = createRng(6);
    expect(rng.binomial(0, 0.4)).toBe(0);
    expect(rng.binomial(25, 0)).toBe(0);
    expect(rng.binomial(25, 1)).toBe(25);
    expect(() => rng.binomial(2.5, 0.1)).toThrow(RangeError);
    expect(() => rng.binomial(10, 1.5)).toThrow(RangeError);
  });
});
