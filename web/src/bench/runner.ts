/**
 * Runs the file-reading speed test: every combination of source (the file
 * itself, or a copy in the browser's private storage), read method and worker
 * count, with warm-up runs first. Timing covers a whole run, from asking the
 * workers to read until the last one replies.
 */
import {
  READ_METHODS,
  type BenchReply,
  type BenchRequest,
  type ReadMethod,
} from "../protocol/bench";
import { median, megabytesPerSecond, percentile } from "./stats";

/** Name of the speed test's temporary copy in the browser's private storage. */
const STORED_COPY_NAME = "speed-test-copy";

/** Choices for one speed test. */
export interface BenchSettings {
  /** Untimed runs before the measured ones, to settle caches. */
  warmups: number;
  /** Measured runs per combination. */
  runs: number;
  /** Bytes per read call (ignored by the stream method). */
  chunkBytes: number;
  /** Worker counts to try, such as [1, 8]. */
  workerCounts: number[];
  /** Also time reading from a copy in the browser's private storage. */
  includeStoredCopy: boolean;
}

/** Where the bytes were read from. */
export type Source = "file" | "stored-copy";

/** The outcome for one combination of source, method and worker count. */
export interface BenchResult {
  source: Source;
  method: ReadMethod;
  workers: number;
  status: "ok" | "unsupported" | "failed" | "skipped";
  /** Why the status isn't "ok". */
  note?: string;
  warmupMs: number[];
  runMs: number[];
  /** MB/s of the typical (median) run. */
  medianMBps: number;
  /** MB/s of the slow end: the run time that 95% of runs beat. */
  p95MBps: number;
}

/** A finished speed test, in the shape saved to `benchmarks/results/`. */
export interface BenchReport {
  schema: "bytesift.read-benchmark/1";
  recordedAt: string;
  /** The bytesift version (git commit) that ran the test. */
  commit: string;
  environment: {
    userAgent: string;
    logicalCores: number;
    /** Approximate device memory in GB, where the browser reveals it. */
    deviceMemoryGB?: number;
  };
  /** Only the size is kept: file names can reveal private information. */
  file: { bytes: number };
  settings: BenchSettings;
  results: BenchResult[];
}

/** Progress shown while the test runs. */
export interface BenchProgress {
  done: number;
  total: number;
  current: string;
}

/** Raised when the user stops the test. */
export class StoppedError extends Error {
  constructor() {
    super("The speed test was stopped.");
  }
}

/** Workers that each answer one request at a time, with replies matched by id. */
class WorkerPool {
  private readonly workers: Worker[];
  private readonly waiting = new Map<number, (reply: BenchReply) => void>();
  private nextId = 1;
  private failure: Error | null = null;

  /** Starts `size` read workers. */
  constructor(size: number) {
    this.workers = Array.from({ length: size }, () => {
      const worker = new Worker(new URL("../workers/readBench.ts", import.meta.url), {
        type: "module",
      });
      worker.onmessage = (event: MessageEvent<BenchReply>) => {
        this.waiting.get(event.data.id)?.(event.data);
        this.waiting.delete(event.data.id);
      };
      worker.onerror = (event) => {
        event.preventDefault();
        this.stop(new Error(`A read worker stopped unexpectedly: ${event.message}`));
      };
      return worker;
    });
  }

  /** Sends `request` (minus its id) to worker `index` and resolves with its reply. */
  ask(index: number, request: DistributiveOmit<BenchRequest, "id">): Promise<BenchReply> {
    if (this.failure) return Promise.reject(this.failure);
    const id = this.nextId++;
    const worker = this.workers[index];
    if (!worker) return Promise.reject(new Error(`No read worker number ${index}.`));
    return new Promise((resolve, reject) => {
      this.waiting.set(id, (reply) => (reply.type === "error" ? reject(new Error(reply.message))
        : resolve(reply)));
      worker.postMessage({ ...request, id } as BenchRequest);
    });
  }

  /** Stops every worker; waiting and future requests fail with `reason`. */
  stop(reason: Error): void {
    this.failure = reason;
    for (const worker of this.workers) worker.terminate();
    for (const settle of this.waiting.values()) {
      settle({ type: "error", id: 0, message: reason.message });
    }
    this.waiting.clear();
  }
}

/** Removes `K` from each member of a union type. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/**
 * Runs the speed test on `file` with `settings`. Calls `onProgress` after each
 * run. Stops early, rejecting with {@link StoppedError}, when `signal` aborts.
 * Always removes the temporary stored copy before finishing.
 */
export async function runBenchmark(
  file: File,
  settings: BenchSettings,
  onProgress: (progress: BenchProgress) => void,
  signal: AbortSignal,
): Promise<BenchReport> {
  const pool = new WorkerPool(Math.max(...settings.workerCounts));
  signal.addEventListener("abort", () => pool.stop(new StoppedError()), { once: true });
  const sources: Source[] = settings.includeStoredCopy ? ["file", "stored-copy"] : ["file"];
  const perCombination = settings.warmups + settings.runs;
  const total = sources.length * READ_METHODS.length * settings.workerCounts.length;
  const progress: BenchProgress = { done: 0, total: total * perCombination, current: "" };
  const results: BenchResult[] = [];

  try {
    for (const source of sources) {
      const target = source === "file" ? file : await storedCopy(pool, file);
      for (const method of READ_METHODS) {
        for (const workers of settings.workerCounts) {
          const result = typeof target === "string"
            ? skipped(source, method, workers, target)
            : await measure(pool, target, source, method, workers, settings, () => {
                progress.done++;
                progress.current = `${source} · ${method} · ${workers} worker(s)`;
                onProgress({ ...progress });
              });
          results.push(result);
          progress.done = results.length * perCombination;
          onProgress({ ...progress });
        }
      }
    }
  } finally {
    if (settings.includeStoredCopy && !signal.aborted) {
      await pool.ask(0, { type: "removeCopy", storageName: STORED_COPY_NAME }).catch(() => {
        // The copy is temporary and replaced on the next run, so a failed delete
        // costs only disk space. The browser can also clear it from site data.
      });
    }
    pool.stop(new Error("The speed test has finished."));
  }
  if (signal.aborted) throw new StoppedError();
  return makeReport(file.size, settings, results);
}

/**
 * Makes the stored copy for the second half of the test. Returns the copy, or
 * a reason string if it can't be made (not enough storage, or a failure).
 */
async function storedCopy(pool: WorkerPool, file: File): Promise<File | string> {
  const { usage = 0, quota = Number.POSITIVE_INFINITY } = await navigator.storage.estimate();
  if (quota - usage < file.size * 1.1) return "not enough browser storage for a copy";
  try {
    const reply = await pool.ask(0, { type: "copy", file, storageName: STORED_COPY_NAME });
    return reply.type === "copied" ? reply.copy : "the copy could not be made";
  } catch (err) {
    if (err instanceof StoppedError) throw err;
    return `the copy failed: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** Returns a result marking a combination as not run, with `reason`. */
function skipped(source: Source, method: ReadMethod, workers: number, reason: string) {
  return empty(source, method, workers, "skipped", reason);
}

/** Returns a result with no timings, `status` and `note`. */
function empty(
  source: Source,
  method: ReadMethod,
  workers: number,
  status: BenchResult["status"],
  note: string,
): BenchResult {
  const none = Number.NaN;
  return { source, method, workers, status, note, warmupMs: [], runMs: [], medianMBps: none,
    p95MBps: none };
}

/**
 * Times reading all of `file` with `method` split evenly across `workers`
 * workers: warm-ups first, then measured runs. Calls `tick` after each run.
 * Returns "unsupported" or "failed" results instead of throwing, except when
 * the test was stopped.
 */
async function measure(
  pool: WorkerPool,
  file: File,
  source: Source,
  method: ReadMethod,
  workers: number,
  settings: BenchSettings,
  tick: () => void,
): Promise<BenchResult> {
  const warmupMs: number[] = [];
  const runMs: number[] = [];
  try {
    for (let run = 0; run < settings.warmups + settings.runs; run++) {
      const ms = await timeOneRun(pool, file, method, workers, settings.chunkBytes);
      if (typeof ms === "string") return empty(source, method, workers, "unsupported", ms);
      (run < settings.warmups ? warmupMs : runMs).push(ms);
      tick();
    }
  } catch (err) {
    if (err instanceof StoppedError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    return empty(source, method, workers, "failed", message);
  }
  return {
    source,
    method,
    workers,
    status: "ok",
    warmupMs,
    runMs,
    medianMBps: megabytesPerSecond(file.size, median(runMs)),
    p95MBps: megabytesPerSecond(file.size, percentile(runMs, 95)),
  };
}

/**
 * Reads all of `file` once, split evenly across `workers` workers, and returns
 * the time taken in ms. Returns a reason string if the method is unsupported.
 * Throws if the bytes read don't add up to the file size.
 */
async function timeOneRun(
  pool: WorkerPool,
  file: File,
  method: ReadMethod,
  workers: number,
  chunkBytes: number,
): Promise<number | string> {
  const share = Math.ceil(file.size / workers);
  const started = performance.now();
  const replies = await Promise.all(
    Array.from({ length: workers }, (_, i) => {
      const start = Math.min(i * share, file.size);
      const end = Math.min(start + share, file.size);
      return pool.ask(i, { type: "read", file, method, start, end, chunkBytes });
    }),
  );
  const ms = performance.now() - started;
  const unsupported = replies.find((r) => r.type === "unsupported");
  if (unsupported?.type === "unsupported") return unsupported.reason;
  const bytes = replies.reduce((sum, r) => sum + (r.type === "read" ? r.bytes : 0), 0);
  if (bytes !== file.size) {
    throw new Error(`Read ${bytes} bytes but the file has ${file.size}.`);
  }
  return ms;
}

/** Assembles the saved report from the finished `results`. */
function makeReport(bytes: number, settings: BenchSettings, results: BenchResult[]): BenchReport {
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  return {
    schema: "bytesift.read-benchmark/1",
    recordedAt: new Date().toISOString(),
    commit: __BYTESIFT_COMMIT__,
    environment: {
      userAgent: navigator.userAgent,
      logicalCores: navigator.hardwareConcurrency || 1,
      ...(memory === undefined ? {} : { deviceMemoryGB: memory }),
    },
    file: { bytes },
    settings,
    results,
  };
}
