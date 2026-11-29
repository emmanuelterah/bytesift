/**
 * The scroll test: drives the real log view for about 16 seconds and records
 * every frame, to show whether scrolling stays smooth. See benchmarks/README.md
 * for what it measures and how to read the results.
 */
import { median, percentile } from "../bench/stats";
import type { ScrollControl } from "../ui/scrollControl";

/** How long each part of the test runs. */
const PHASE_MS = 5000;
/** Idle frames timed first, to learn the display's frame interval. */
const IDLE_MS = 1000;
/** Rows moved per frame: like a mouse wheel, then like a fast fling. */
const STEADY_ROWS_PER_FRAME = 2;
const FLING_ROWS_PER_FRAME = 40;
/** How often the jump phase jumps somewhere new. */
const JUMP_EVERY_MS = 250;
/** A frame is smooth within this many display intervals. */
const SMOOTH_FRAME = 1.25;
/** Rows must appear this soon after a jump. */
const FILL_LIMIT_MS = 100;

/** Frame times of one part of the test. */
export interface PhaseResult {
  name: "steady" | "fling" | "jumps";
  frames: number;
  medianMs: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  /** Frames slower than the smooth limit. */
  slowFrames: number;
  /**
   * The app's own work per frame: moving the view and updating the rows on
   * screen. The rest of a frame is the browser's (style, layout, painting).
   */
  updateMedianMs: number;
  updateP95Ms: number;
}

/** How fast rows appeared after jumping. */
export interface JumpResult {
  jumps: number;
  fillMedianMs: number;
  fillP95Ms: number;
  /** Jumps whose rows hadn't appeared by the next jump; counted as taking that long. */
  unfilled: number;
}

/** The figures the test reports, before the app adds file and memory details. */
export interface ScrollMeasurement {
  /** The display's frame interval, from idle frames: 16.7 ms at 60 Hz. */
  frameIntervalMs: number;
  /** Frames above this count as slow: {@link SMOOTH_FRAME} intervals. */
  smoothLimitMs: number;
  fillLimitMs: number;
  phases: PhaseResult[];
  jumps: JumpResult;
  /** Whether every check passed, and which didn't. */
  verdict: { smooth: boolean; failures: string[] };
}

/** Raised when the user stops the test. */
export class StoppedError extends Error {}

/**
 * Runs the test on `view`. Reports `(phase, fraction done)` as it goes, at
 * most every animation frame. Rejects with {@link StoppedError} if `signal`
 * aborts. Leaves the view where it started.
 */
export async function measureScrolling(
  view: ScrollControl,
  onProgress: (phase: string, done: number) => void,
  signal: AbortSignal,
): Promise<ScrollMeasurement> {
  const startRow = view.topRow();
  try {
    const idle = await frames(IDLE_MS, () => {}, signal);
    const frameIntervalMs = median(idle.gaps);
    const smoothLimitMs = frameIntervalMs * SMOOTH_FRAME;
    const total = view.totalRows();

    onProgress("steady scrolling", 0);
    view.scrollTo(Math.floor(total * 0.25));
    const steady = await frames(PHASE_MS, (elapsed) => {
      view.scrollTo(view.topRow() + STEADY_ROWS_PER_FRAME);
      onProgress("steady scrolling", elapsed / PHASE_MS);
    }, signal);

    view.scrollTo(Math.floor(total * 0.5));
    const fling = await frames(PHASE_MS, (elapsed) => {
      view.scrollTo(view.topRow() + FLING_ROWS_PER_FRAME);
      onProgress("fast scrolling", elapsed / PHASE_MS);
    }, signal);

    const random = seededRandom(42);
    const fills: number[] = [];
    let unfilled = 0;
    let jumpedAt = -Infinity;
    let filled = true;
    const jumpFrames = await frames(PHASE_MS, (elapsed) => {
      if (!filled && view.waiting() === 0) {
        fills.push(elapsed - jumpedAt);
        filled = true;
      }
      if (elapsed - jumpedAt >= JUMP_EVERY_MS) {
        if (!filled) {
          unfilled++;
          fills.push(elapsed - jumpedAt);
        }
        view.scrollTo(Math.floor(random() * total));
        jumpedAt = elapsed;
        filled = false;
      }
      onProgress("jumping around", elapsed / PHASE_MS);
    }, signal);

    const phases = [
      summarise("steady", steady, smoothLimitMs),
      summarise("fling", fling, smoothLimitMs),
      summarise("jumps", jumpFrames, smoothLimitMs),
    ];
    const jumps: JumpResult = {
      jumps: fills.length,
      fillMedianMs: round(median(fills)),
      fillP95Ms: round(percentile(fills, 95)),
      unfilled,
    };
    const failures: string[] = [];
    for (const phase of phases.slice(0, 2)) {
      if (phase.p95Ms > smoothLimitMs) {
        failures.push(`${phase.name}: 95% of frames took up to ${phase.p95Ms} ms`);
      }
    }
    if (!(jumps.fillP95Ms <= FILL_LIMIT_MS)) {
      failures.push(`jumps: rows took up to ${jumps.fillP95Ms} ms to appear (95%)`);
    }
    return {
      frameIntervalMs: round(frameIntervalMs),
      smoothLimitMs: round(smoothLimitMs),
      fillLimitMs: FILL_LIMIT_MS,
      phases,
      jumps,
      verdict: { smooth: failures.length === 0, failures },
    };
  } finally {
    view.scrollTo(startRow);
  }
}

/** Times recorded over a run of frames. */
interface Frames {
  /** Between one frame and the next. */
  gaps: number[];
  /** Spent in `step` each frame. */
  updates: number[];
}

/**
 * Calls `step` once per animation frame for `ms`, with the time since the
 * first frame, and resolves with the time between frames and the time each
 * `step` took. Rejects with {@link StoppedError} when `signal` aborts.
 */
function frames(
  ms: number,
  step: (elapsed: number) => void,
  signal: AbortSignal,
): Promise<Frames> {
  return new Promise((resolve, reject) => {
    const gaps: number[] = [];
    const updates: number[] = [];
    let first: number | undefined;
    let last: number | undefined;
    const tick = (now: number) => {
      if (signal.aborted) return reject(new StoppedError());
      first ??= now;
      if (last !== undefined) gaps.push(now - last);
      last = now;
      if (now - first >= ms) return resolve({ gaps, updates });
      const started = performance.now();
      step(now - first);
      updates.push(performance.now() - started);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

/** Frame-time figures, rounded to 0.1 ms. */
function summarise(name: PhaseResult["name"], run: Frames, limit: number): PhaseResult {
  const { gaps, updates } = run;
  return {
    name,
    frames: gaps.length,
    medianMs: round(median(gaps)),
    p95Ms: round(percentile(gaps, 95)),
    p99Ms: round(percentile(gaps, 99)),
    maxMs: round(Math.max(...gaps)),
    slowFrames: gaps.filter((g) => g > limit).length,
    updateMedianMs: round(median(updates)),
    updateP95Ms: round(percentile(updates, 95)),
  };
}

const round = (ms: number) => Math.round(ms * 10) / 10;

/** Numbers in [0, 1), the same for the same seed, so every run jumps alike. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    // Mulberry32.
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
