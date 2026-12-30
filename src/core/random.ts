export const FACTOR_DENOMINATOR = 1_000_000n;
export const DEFAULT_MIN_FACTOR = 0.35;
export const DEFAULT_MAX_FACTOR = 2.85;
export const DEFAULT_EXCLUDE_NEAR_ONE: [number, number] = [0.9, 1.1];

export interface RationalFactor {
  factor: number;
  numerator: bigint;
  denominator: bigint;
}

/**
 * Draw a cryptographically secure uniform floating-point number in [0, 1)
 * with 53 bits of entropy using Web Crypto (`globalThis.crypto.getRandomValues`).
 * Fails closed if CSPRNG is unavailable; never falls back to Math.random().
 */
export function cryptoRandomUnit(): number {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || typeof cryptoObj.getRandomValues !== "function") {
    throw new Error(
      "CSPRNG unavailable: globalThis.crypto.getRandomValues is required for secure random scaling"
    );
  }
  const buf = new Uint32Array(2);
  cryptoObj.getRandomValues(buf);
  const hi = buf[0]! >>> 5; // 27 bits
  const lo = buf[1]! >>> 6; // 26 bits
  return (hi * 67_108_864 + lo) / 9_007_199_254_740_992; // / 2^53
}

export interface FactorGeneratorOptions {
  minFactor?: number;
  maxFactor?: number;
  excludeNearOne?: [number, number] | false;
  randomUnit?: () => number;
}

/**
 * Generate an exact rational scaling factor `numerator / 1_000_000n` uniformly
 * distributed across the allowed range(s).
 */
export function generateScaleFactor(options: FactorGeneratorOptions = {}): RationalFactor {
  const minFactor = options.minFactor ?? DEFAULT_MIN_FACTOR;
  const maxFactor = options.maxFactor ?? DEFAULT_MAX_FACTOR;
  const excludeNearOne =
    options.excludeNearOne === undefined ? DEFAULT_EXCLUDE_NEAR_ONE : options.excludeNearOne;

  if (!Number.isFinite(minFactor) || !Number.isFinite(maxFactor) || minFactor <= 0 || maxFactor <= 0) {
    throw new Error("Invalid scale factor bounds: minFactor and maxFactor must be positive finite numbers");
  }
  if (minFactor > maxFactor) {
    throw new Error("Invalid scale factor bounds: minFactor must be <= maxFactor");
  }

  const unit = options.randomUnit ? options.randomUnit() : cryptoRandomUnit();
  if (!Number.isFinite(unit) || unit < 0 || unit >= 1) {
    throw new Error("Invalid randomUnit output: expected a finite number in [0, 1)");
  }

  const minMicros = Math.max(1, Math.round(minFactor * Number(FACTOR_DENOMINATOR)));
  const maxMicros = Math.max(minMicros, Math.round(maxFactor * Number(FACTOR_DENOMINATOR)));

  const intervals: Array<[number, number]> = [];
  if (excludeNearOne !== false) {
    const [exLow, exHigh] = excludeNearOne;
    if (!Number.isFinite(exLow) || !Number.isFinite(exHigh) || exLow > exHigh) {
      throw new Error("Invalid excludeNearOne interval");
    }
    const exLowMicros = Math.round(exLow * Number(FACTOR_DENOMINATOR));
    const exHighMicros = Math.round(exHigh * Number(FACTOR_DENOMINATOR));

    if (exHighMicros < minMicros || exLowMicros > maxMicros) {
      intervals.push([minMicros, maxMicros]);
    } else {
      if (minMicros < exLowMicros) {
        intervals.push([minMicros, exLowMicros - 1]);
      }
      if (maxMicros > exHighMicros) {
        intervals.push([exHighMicros + 1, maxMicros]);
      }
    }
  } else {
    intervals.push([minMicros, maxMicros]);
  }

  if (intervals.length === 0) {
    throw new Error("No valid scale factor interval remains after applying excludeNearOne");
  }

  let totalPoints = 0;
  for (const [lo, hi] of intervals) {
    totalPoints += hi - lo + 1;
  }

  let offset = Math.floor(unit * totalPoints);
  if (offset >= totalPoints) {
    offset = totalPoints - 1;
  }

  let chosenMicros = intervals[0]![0];
  for (const [lo, hi] of intervals) {
    const span = hi - lo + 1;
    if (offset < span) {
      chosenMicros = lo + offset;
      break;
    }
    offset -= span;
  }

  const numerator = BigInt(chosenMicros);
  return {
    factor: chosenMicros / Number(FACTOR_DENOMINATOR),
    numerator,
    denominator: FACTOR_DENOMINATOR,
  };
}
