import { createSignal, For, Show } from "solid-js";
import { engine, keptFields } from "../engine";
import { measureScrolling, type ScrollMeasurement, StoppedError } from "../measure/scrollTest";
import { bytes, count } from "./format";
import { saveReport } from "./saveReport";
import { scrollControl } from "./scrollControl";

/** A saved scroll-test result; see benchmarks/README.md. */
interface ScrollReport {
  schema: "bytesift.scroll-test/1";
  recordedAt: string;
  commit: string;
  environment: {
    userAgent: string;
    logicalCores: number;
    deviceMemoryGB?: number;
    screen: { width: number; height: number; pixelRatio: number };
  };
  /** Size and shape only: file names can reveal private information. */
  file: { bytes: number; format: string; rows: number; shards: number; keptFields: number };
  opening: { indexMs: number; fieldsMs: number };
  /** WebAssembly memory includes the stored fields; the JS heap is Chromium only. */
  memory: { fieldBytes: number; wasmBytes: number; jsHeapBytes?: number };
  measurement: ScrollMeasurement;
}

/** How often the progress line may change, so the panel costs no frames. */
const PROGRESS_EVERY_MS = 250;

/**
 * The scroll-test button and its panel. The test needs the kept fields to be
 * ready, so it measures the view as people use it, level colours included.
 */
export default function ScrollTest() {
  const [open, setOpen] = createSignal(false);
  const [progress, setProgress] = createSignal("");
  const [report, setReport] = createSignal<ScrollReport | null>(null);
  const [problem, setProblem] = createSignal<string | null>(null);
  const [running, setRunning] = createSignal(false);
  let stop: AbortController | null = null;

  const ready = () => engine.fields().status === "ready" && scrollControl() !== null;

  const run = async () => {
    const view = scrollControl();
    const info = engine.info();
    const state = engine.fields();
    if (!view || !info || state.status !== "ready") return;
    setOpen(true);
    setReport(null);
    setProblem(null);
    stop = new AbortController();
    setRunning(true);
    let lastShown = 0;
    try {
      const measurement = await measureScrolling(
        view,
        (phase, done) => {
          const now = performance.now();
          if (now - lastShown < PROGRESS_EVERY_MS) return;
          lastShown = now;
          setProgress(`Measuring ${phase}… ${Math.round(done * 100)}%`);
        },
        stop.signal,
      );
      const heap = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
      const device = navigator as Navigator & { deviceMemory?: number };
      setReport({
        schema: "bytesift.scroll-test/1",
        recordedAt: new Date().toISOString(),
        commit: __BYTESIFT_COMMIT__,
        environment: {
          userAgent: navigator.userAgent,
          logicalCores: navigator.hardwareConcurrency || 0,
          deviceMemoryGB: device.deviceMemory,
          screen: {
            width: screen.width,
            height: screen.height,
            pixelRatio: window.devicePixelRatio,
          },
        },
        file: {
          bytes: info.size,
          format: info.format,
          rows: info.rows,
          shards: info.shards,
          keptFields: keptFields().length,
        },
        opening: { indexMs: Math.round(info.indexMs), fieldsMs: Math.round(state.ready.fieldsMs) },
        memory: {
          fieldBytes: state.ready.fieldBytes,
          wasmBytes: state.ready.wasmBytes,
          jsHeapBytes: heap?.usedJSHeapSize,
        },
        measurement,
      });
    } catch (err) {
      if (err instanceof StoppedError) setOpen(false);
      else setProblem(err instanceof Error ? err.message : String(err));
    } finally {
      stop = null;
      setRunning(false);
    }
  };

  return (
    <>
      <button
        class="rounded-md border border-zinc-700 px-2.5 py-1 text-xs text-zinc-300
          hover:border-sky-600 hover:text-sky-300 disabled:opacity-40"
        disabled={!ready() || running()}
        onClick={() => void run()}
        title="Scroll this file automatically for about 16 seconds and measure how smooth it is"
      >
        Scroll test
      </button>
      <Show when={open()}>
        <aside
          class="fixed right-4 bottom-4 z-30 w-[26rem] rounded-md border border-zinc-700
            bg-zinc-900 p-3 text-xs text-zinc-300 shadow-xl"
          aria-live="polite"
        >
          <Show
            when={report()}
            fallback={
              <div class="flex items-center gap-3">
                <span class="flex-1">{problem() ?? (progress() || "Starting…")}</span>
                <Show
                  when={!problem()}
                  fallback={<button onClick={() => setOpen(false)}>Close</button>}
                >
                  <button class="text-zinc-400 hover:text-zinc-100" onClick={() => stop?.abort()}>
                    Stop
                  </button>
                </Show>
              </div>
            }
          >
            {(r) => <Results report={r()} onClose={() => setOpen(false)} />}
          </Show>
        </aside>
      </Show>
    </>
  );
}

/** The verdict, frame times, jump times and memory, with save and close. */
function Results(props: { report: ScrollReport; onClose: () => void }) {
  const m = () => props.report.measurement;
  const names: Record<string, string> = {
    steady: "Steady",
    fling: "Fast",
    jumps: "Jumping",
  };
  return (
    <div class="flex flex-col gap-2">
      <p
        class="font-medium"
        classList={{
          "text-emerald-400": m().verdict.smooth,
          "text-amber-400": !m().verdict.smooth,
        }}
      >
        {m().verdict.smooth ? "Smooth" : "Not smooth enough"}: frames counted slow above{" "}
        {m().smoothLimitMs} ms (display {m().frameIntervalMs} ms)
      </p>
      <For each={m().verdict.failures}>{(f) => <p class="text-amber-300">{f}</p>}</For>
      <table class="w-full text-right tabular-nums">
        <thead class="text-zinc-500">
          <tr>
            <th class="text-left font-normal">Scrolling</th>
            <th class="font-normal">frames</th>
            <th class="font-normal">median</th>
            <th class="font-normal">95%</th>
            <th class="font-normal">worst</th>
            <th class="font-normal">slow</th>
            <th class="font-normal" title="bytesift's own work per frame, 95%">ours</th>
          </tr>
        </thead>
        <tbody>
          <For each={m().phases}>
            {(p) => (
              <tr>
                <td class="text-left">{names[p.name]}</td>
                <td>{p.frames}</td>
                <td>{p.medianMs} ms</td>
                <td>{p.p95Ms} ms</td>
                <td>{p.maxMs} ms</td>
                <td>{p.slowFrames}</td>
                <td>{p.updateP95Ms} ms</td>
              </tr>
            )}
          </For>
        </tbody>
      </table>
      <p>
        After {m().jumps.jumps} jumps, rows appeared in {m().jumps.fillMedianMs} ms typically
        and{" "}
        {m().jumps.fillP95Ms} ms at worst for 95%
        {m().jumps.unfilled ? `; ${m().jumps.unfilled} took longer than a jump` : ""}.
      </p>
      <p class="text-zinc-500">
        {bytes(props.report.file.bytes)}, {count(props.report.file.rows)} rows; opened in{" "}
        {(props.report.opening.indexMs / 1000).toFixed(1)} s, fields in{" "}
        {(props.report.opening.fieldsMs / 1000).toFixed(1)} s; engine memory{" "}
        {bytes(props.report.memory.wasmBytes)}
        {props.report.memory.jsHeapBytes
          ? `, page memory ${bytes(props.report.memory.jsHeapBytes)}`
          : ""}
        .
      </p>
      <div class="flex justify-end gap-2">
        <button class="px-2 py-1 text-zinc-400 hover:text-zinc-100" onClick={props.onClose}>
          Close
        </button>
        <button
          class="rounded-md bg-sky-600 px-3 py-1 font-medium text-white hover:bg-sky-500"
          onClick={() => saveReport("scroll", props.report)}
        >
          Save results as JSON
        </button>
      </div>
    </div>
  );
}
