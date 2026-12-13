import { createSignal, For, Show } from "solid-js";
import { engine, timeSearch } from "../engine";
import { median, percentile } from "../bench/stats";
import { count } from "./format";
import { saveReport } from "./saveReport";

/** The searches of the architecture doc's §11, each a different kind of work. */
const SEARCHES: { text: string; kind: string }[] = [
  { text: "status >= 500 AND latency_ms > 1200", kind: "Kept fields only" },
  { text: 'message CONTAINS "timeout"', kind: "Text in a field" },
  { text: 'path =~ "^/api/v2/pay" AND level == "ERROR"', kind: "A pattern and a field" },
  { text: '"reset" OR "refused" OR "timeout"', kind: "Any of several words" },
];
const WARM_UPS = 3;
const RUNS = 10;

/** One search's timings. */
interface Timed {
  text: string;
  kind: string;
  matches: number;
  /** Lines settled from memory, and read, on the last run. */
  certain: number;
  checked: number;
  times: number[];
}

/** What the test is doing: nothing yet, running, done, or stopped by an error. */
type State =
  | { status: "idle" }
  | { status: "running"; search: number; run: number }
  | { status: "done"; results: Timed[]; finishedAt: string }
  | { status: "failed"; message: string };

const [state, setState] = createSignal<State>({ status: "idle" });

/** Whether a search speed test is running. */
export const speedTestRunning = () => state().status === "running";

/**
 * Runs each search {@link WARM_UPS} times to warm up, then {@link RUNS} times
 * for real, on the files open, one after another.
 */
export async function runSpeedTest(): Promise<void> {
  const results: Timed[] = [];
  try {
    for (const [i, { text, kind }] of SEARCHES.entries()) {
      const times: number[] = [];
      let last = { matches: 0, certain: 0, checked: 0 };
      for (let run = 0; run < WARM_UPS + RUNS; run++) {
        setState({ status: "running", search: i, run });
        const { ms, result } = await timeSearch(text);
        if (run >= WARM_UPS) times.push(ms);
        last = result;
      }
      results.push({ text, kind, ...last, times });
    }
    setState({ status: "done", results, finishedAt: new Date().toISOString() });
  } catch (err) {
    setState({ status: "failed", message: err instanceof Error ? err.message : String(err) });
  }
}

/** A time for people: tenths below 10 ms, whole milliseconds above. */
function ms(value: number): string {
  return value < 10 ? `${value.toFixed(1)} ms` : `${count(Math.round(value))} ms`;
}

/** Saves the results, with this browser and the files, as a report. */
function save(results: Timed[], recordedAt: string): void {
  const info = engine.info();
  const report = {
    recordedAt,
    environment: {
      userAgent: navigator.userAgent,
      cores: navigator.hardwareConcurrency,
    },
    files: info?.files.map((f) => ({ name: f.name, format: f.format, size: f.size, rows: f.rows })),
    workers: info?.shards,
    warmUps: WARM_UPS,
    runs: RUNS,
    searches: results.map((r) => ({
      ...r,
      medianMs: median(r.times),
      p95Ms: percentile(r.times, 95),
    })),
  };
  saveReport("search", report);
}

/**
 * The search speed test on the File page: what it does, the button, and
 * once run, each search's typical and slowest times.
 */
export default function SpeedTest() {
  const progress = () => {
    const s = state();
    if (s.status !== "running") return "";
    const run = s.run < WARM_UPS ? `warm-up ${s.run + 1}` : `run ${s.run - WARM_UPS + 1}`;
    return `Search ${s.search + 1} of ${SEARCHES.length}, ${run}`;
  };
  return (
    <div class="flex flex-col gap-3 py-3">
      <div class="flex items-center gap-4">
        <div class="min-w-0 flex-1">
          <p class="text-body font-medium text-ink">Search speed</p>
          <p class="text-meta text-ink-2">
            Runs four kinds of search on these lines, {WARM_UPS} times to warm up and {RUNS} times
            to measure, and shows the typical and the slowest.
          </p>
        </div>
        <button
          class="press h-8 shrink-0 rounded-full border border-hairline px-4 text-body text-ink
            hover:border-hairline-strong hover:bg-raised disabled:opacity-40"
          disabled={speedTestRunning()}
          onClick={() => void runSpeedTest()}
        >
          {speedTestRunning() ? "Running…" : "Run search speed test"}
        </button>
      </div>
      <Show when={speedTestRunning()}>
        <p class="text-meta text-ink-3" role="status">
          {progress()}
        </p>
      </Show>
      <Show when={state().status === "failed" && state()}>
        {(failed) => (
          <p class="text-meta text-error" role="alert">
            {(failed() as Extract<State, { status: "failed" }>).message}
          </p>
        )}
      </Show>
      <Show when={state().status === "done" && (state() as Extract<State, { status: "done" }>)}>
        {(done) => (
          <div class="flex flex-col gap-2">
            <table class="w-full text-meta">
              <thead>
                <tr class="text-left text-ink-3">
                  <th class="py-1 font-normal">Search</th>
                  <th class="w-24 py-1 text-right font-normal">Matches</th>
                  <th class="w-20 py-1 text-right font-normal">Typical</th>
                  <th class="w-24 py-1 text-right font-normal">Slowest 5%</th>
                </tr>
              </thead>
              <tbody>
                <For each={done().results}>
                  {(r) => (
                    <tr class="border-t border-hairline">
                      <td class="max-w-0 py-1.5 pr-4">
                        <p class="truncate font-mono text-log text-ink" title={r.text}>
                          {r.text}
                        </p>
                        <p class="text-ink-3">
                          {r.kind}
                          {r.checked > 0 ? `; ${count(r.checked)} records read` : "; from memory"}
                        </p>
                      </td>
                      <td class="py-1.5 text-right text-ink-2 tabular-nums">{count(r.matches)}</td>
                      <td class="py-1.5 text-right text-ink tabular-nums">{ms(median(r.times))}</td>
                      <td class="py-1.5 text-right text-ink-2 tabular-nums">
                        {ms(percentile(r.times, 95))}
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
            <div class="flex justify-end">
              <button
                class="press h-7 rounded-full px-3 text-meta text-ink-2 ring-1 ring-hairline
                  hover:bg-raised hover:text-ink"
                onClick={() => save(done().results, done().finishedAt)}
              >
                Save results
              </button>
            </div>
          </div>
        )}
      </Show>
    </div>
  );
}
