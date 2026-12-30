/**
 * Deterministic PRNG helpers. Chaos injection uses only seeded generators.
 */

export type RandomFn = () => number;

/** Mulberry32: 32-bit seeded generator returning floats in [0, 1). */
export function mulberry32(seed: number): RandomFn {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let next = state;
    next = Math.imul(next ^ (next >>> 15), next | 1);
    next ^= next + Math.imul(next ^ (next >>> 7), next | 61);
    return ((next ^ (next >>> 14)) >>> 0) / 4294967296;
  };
}

/** SplitMix32 mixer used to derive independent streams from one seed. */
export function splitmix32(seed: number): RandomFn {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x9e3779b9) >>> 0;
    let next = state;
    next = Math.imul(next ^ (next >>> 16), 0x21f0aaad);
    next = Math.imul(next ^ (next >>> 15), 0x735a2d97);
    return ((next ^ (next >>> 15)) >>> 0) / 4294967296;
  };
}

export function createSeededRng(seed: number): RandomFn {
  if (!Number.isInteger(seed)) {
    throw new Error("Chaos seed must be an integer");
  }
  return mulberry32(seed >>> 0);
}

export function randomInt(rng: RandomFn, minInclusive: number, maxInclusive: number): number {
  if (maxInclusive < minInclusive) {
    throw new Error("randomInt max must be >= min");
  }
  const span = maxInclusive - minInclusive + 1;
  return minInclusive + Math.floor(rng() * span);
}
