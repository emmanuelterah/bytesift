/** Small statistics helpers for the speed test. All are pure functions. */

/**
 * Returns the value below which `p` percent of `values` fall, using linear
 * interpolation between the two nearest values. Returns NaN for an empty list.
 * `p` is clamped to 0–100. Does not change `values`.
 */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (Math.min(Math.max(p, 0), 100) / 100) * (sorted.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  const lowValue = sorted[low]!;
  return lowValue + (sorted[high]! - lowValue) * (rank - low);
}

/** Returns the middle value of `values`, or NaN for an empty list. */
export const median = (values: readonly number[]): number => percentile(values, 50);

/** Converts `bytes` read in `ms` milliseconds to MB/s (1 MB = 1,048,576 bytes). */
export function megabytesPerSecond(bytes: number, ms: number): number {
  return ms > 0 ? bytes / 1048576 / (ms / 1000) : Number.NaN;
}
