// A small seeded random number generator, so every simulation in Notary gives
// the same answer for the same seed.

export interface Rng {
  /** Uniform on [0, 1). */
  uniform(): number;
  /** Standard normal: mean 0, variance 1. */
  normal(): number;
  /** Number of successes in n independent trials with success chance p. */
  binomial(n: number, p: number): number;
}

/** mulberry32: a 32-bit generator, fast and good enough for Monte Carlo. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function createRng(seed: number): Rng {
  const uniform = mulberry32(seed);

  // Box-Muller. 1 - u is in (0, 1], so the log never sees zero.
  function normal(): number {
    const u = 1 - uniform();
    const v = uniform();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  // Inversion: walk the binomial CDF until it passes a uniform draw.
  function binomialByInversion(n: number, p: number): number {
    const ratio = p / (1 - p);
    let pmf = (1 - p) ** n;
    let cdf = pmf;
    const u = uniform();
    let k = 0;
    while (u > cdf && k < n) {
      pmf *= (ratio * (n - k)) / (k + 1);
      k += 1;
      cdf += pmf;
    }
    return k;
  }

  function binomial(n: number, p: number): number {
    if (!Number.isInteger(n) || n < 0) throw new RangeError(`binomial: n must be a whole number >= 0, got ${n}`);
    if (!(p >= 0 && p <= 1)) throw new RangeError(`binomial: p must be in [0, 1], got ${p}`);
    if (p === 0) return 0;
    if (p === 1) return n;
    if (p > 0.5) return n - binomial(n, 1 - p);
    // Inversion starts from (1-p)^n, which underflows to 0 for large n. A sum
    // of binomials over chunks of trials is still binomial, so draw in chunks
    // small enough that (1-p)^chunk stays above e^-500.
    const chunk = Math.max(1, Math.floor(500 / -Math.log1p(-p)));
    let successes = 0;
    for (let done = 0; done < n; done += chunk) {
      successes += binomialByInversion(Math.min(chunk, n - done), p);
    }
    return successes;
  }

  return { uniform, normal, binomial };
}
