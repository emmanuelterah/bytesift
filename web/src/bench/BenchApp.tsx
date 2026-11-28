import { createSignal, For, Show } from "solid-js";
import { bytes } from "../ui/format";
import {
  runBenchmark,
  StoppedError,
  type BenchProgress,
  type BenchReport,
  type BenchSettings,
} from "./runner";

/** Read sizes offered, in MB. bytesift's shards read 4 MB at a time. */
const CHUNK_CHOICES_MB = [1, 4, 16];
/** Allowed ranges for the run counts. */
const RUN_LIMITS = { warmups: [0, 10], runs: [1, 50] } as const;

/**
 * The speed-test page: pick a file and settings, run the test, see the
 * results, and save them as a JSON file. Nothing is uploaded.
 */
export default function BenchApp() {
  const cores = navigator.hardwareConcurrency || 1;
  const [file, setFile] = createSignal<File | null>(null);
  const [warmups, setWarmups] = createSignal("3");
  const [runs, setRuns] = createSignal("10");
  const [chunkMb, setChunkMb] = createSignal(4);
  const [storedCopy, setStoredCopy] = createSignal(true);
  const [inputError, setInputError] = createSignal<string | null>(null);
  const [progress, setProgress] = createSignal<BenchProgress | null>(null);
  const [report, setReport] = createSignal<BenchReport | null>(null);
  const [runError, setRunError] = createSignal<string | null>(null);
  let stopper: AbortController | null = null;

  /**
   * Checks the settings. Returns them, or null after showing what is wrong
   * next to the form.
   */
  const validSettings = (): BenchSettings | null => {
    const w = Number(warmups());
    const r = Number(runs());
    const [wMin, wMax] = RUN_LIMITS.warmups;
    const [rMin, rMax] = RUN_LIMITS.runs;
    if (!file()) return fail("Choose a file to read first.");
    if (!Number.isInteger(w) || w < wMin || w > wMax) {
      return fail(`Warm-up runs must be a whole number from ${wMin} to ${wMax}.`);
    }
    if (!Number.isInteger(r) || r < rMin || r > rMax) {
      return fail(`Measured runs must be a whole number from ${rMin} to ${rMax}.`);
    }
    return {
      warmups: w,
      runs: r,
      chunkBytes: chunkMb() * 1024 * 1024,
      workerCounts: cores > 1 ? [1, cores] : [1],
      includeStoredCopy: storedCopy(),
    };
  };
  /** Shows `message` as the form's error and returns null. */
  const fail = (message: string): null => {
    setInputError(message);
    return null;
  };

  /** Runs the test with the current settings and shows the outcome. */
  const start = async () => {
    const settings = validSettings();
    const chosen = file();
    if (!settings || !chosen) return;
    setInputError(null);
    setRunError(null);
    setReport(null);
    stopper = new AbortController();
    try {
      setReport(await runBenchmark(chosen, settings, setProgress, stopper.signal));
    } catch (err) {
      if (!(err instanceof StoppedError)) {
        setRunError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      stopper = null;
      setProgress(null);
    }
  };

  /** Saves the report as a JSON file through the browser's download, never the network. */
  const save = () => {
    const current = report();
    if (!current) return;
    const blob = new Blob([JSON.stringify(current, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    const browser = browserName(current.environment.userAgent);
    link.href = url;
    link.download = `read-${browser}-${current.recordedAt.slice(0, 10)}.json`;
    link.click();
    // Give the download time to start before the address is released.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  const running = () => progress() !== null;
  const mbps = (value: number) => (Number.isFinite(value) ? value.toFixed(0) : "–");

  return (
    <div class="mx-auto flex max-w-4xl flex-col gap-4 p-6 text-sm">
      <header class="flex items-baseline gap-3">
        <h1 class="text-lg font-semibold">
          byte<span class="text-sky-400">sift</span> speed test
        </h1>
        <a class="ml-auto text-sky-400 hover:underline" href="./">Back to the app</a>
      </header>
      <p class="text-zinc-400">
        Measures how fast this browser can read a local file. Nothing bytesift does can be
        faster than this. Use a file of 1 GB or more, close other heavy apps, and run each
        browser on the same file. The file is read in place and never uploaded.
      </p>

      <div class="grid grid-cols-2 gap-3 rounded-md border border-zinc-800 bg-zinc-900 p-4">
        <label class="col-span-2 flex flex-col gap-1">
          File to read
          <input
            type="file"
            disabled={running()}
            onChange={(e) => setFile(e.currentTarget.files?.[0] ?? null)}
          />
          <Show when={file()}>
            {(f) => <span class="text-zinc-500">{bytes(f().size)}</span>}
          </Show>
        </label>
        <label class="flex flex-col gap-1">
          Warm-up runs ({RUN_LIMITS.warmups[0]}–{RUN_LIMITS.warmups[1]})
          <input class="rounded bg-zinc-800 px-2 py-1" value={warmups()} disabled={running()}
            onInput={(e) => setWarmups(e.currentTarget.value)} inputmode="numeric" />
        </label>
        <label class="flex flex-col gap-1">
          Measured runs ({RUN_LIMITS.runs[0]}–{RUN_LIMITS.runs[1]})
          <input class="rounded bg-zinc-800 px-2 py-1" value={runs()} disabled={running()}
            onInput={(e) => setRuns(e.currentTarget.value)} inputmode="numeric" />
        </label>
        <label class="flex flex-col gap-1">
          Read size
          <select class="rounded bg-zinc-800 px-2 py-1" disabled={running()}
            onChange={(e) => setChunkMb(Number(e.currentTarget.value))}>
            <For each={CHUNK_CHOICES_MB}>
              {(mb) => <option value={mb} selected={mb === chunkMb()}>{mb} MB</option>}
            </For>
          </select>
        </label>
        <label class="flex items-center gap-2 self-end">
          <input type="checkbox" checked={storedCopy()} disabled={running()}
            onChange={(e) => setStoredCopy(e.currentTarget.checked)} />
          Also time a copy in the browser's private storage
        </label>
        <p class="col-span-2 text-zinc-500">
          Each method is timed with 1 worker{cores > 1 ? ` and with ${cores} workers` : ""}.
        </p>
        <Show when={inputError()}>
          <p class="col-span-2 text-red-300">{inputError()}</p>
        </Show>
        <div class="col-span-2 flex gap-2">
          <button class="rounded-md bg-sky-600 px-3 py-1.5 font-medium text-white
            hover:bg-sky-500 disabled:opacity-50" disabled={running()} onClick={() => void start()}>
            Run the speed test
          </button>
          <Show when={running()}>
            <button class="rounded-md border border-zinc-700 px-3 py-1.5 hover:bg-zinc-800"
              onClick={() => stopper?.abort()}>
              Stop
            </button>
          </Show>
        </div>
      </div>

      <Show when={progress()}>
        {(p) => (
          <p class="text-zinc-400">
            Run {p().done} of {p().total} · {p().current}
          </p>
        )}
      </Show>
      <Show when={runError()}>
        <p class="rounded-md border border-red-900 bg-red-950/40 p-3 text-red-300">
          The speed test failed: {runError()}
        </p>
      </Show>

      <Show when={report()}>
        {(r) => (
          <div class="flex flex-col gap-2">
            <table class="w-full border-collapse text-left font-mono text-xs">
              <thead class="text-zinc-500">
                <tr>
                  <th class="py-1">Source</th><th>Method</th><th>Workers</th>
                  <th class="text-right">Typical MB/s</th><th class="text-right">Slow-end MB/s</th>
                  <th class="pl-4">Status</th>
                </tr>
              </thead>
              <tbody>
                <For each={r().results}>
                  {(row) => (
                    <tr class="border-t border-zinc-800">
                      <td class="py-1">{row.source}</td><td>{row.method}</td><td>{row.workers}</td>
                      <td class="text-right">{mbps(row.medianMBps)}</td>
                      <td class="text-right">{mbps(row.p95MBps)}</td>
                      <td class="pl-4 text-zinc-500">{row.note ?? row.status}</td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
            <p class="text-zinc-500">
              Typical is the median run. Slow end is the run time 95% of runs beat.
            </p>
            <button class="self-start rounded-md border border-zinc-700 px-3 py-1.5
              hover:bg-zinc-800" onClick={save}>
              Save results as JSON
            </button>
          </div>
        )}
      </Show>
    </div>
  );
}

/** Returns a short browser name for file names: firefox, edge, chrome, safari or other. */
function browserName(userAgent: string): string {
  if (/Firefox\//.test(userAgent)) return "firefox";
  if (/Edg\//.test(userAgent)) return "edge";
  if (/Chrome\//.test(userAgent)) return "chrome";
  if (/Safari\//.test(userAgent)) return "safari";
  return "other";
}
