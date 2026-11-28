import { createSignal, Match, Switch } from "solid-js";
import { engine, openFile } from "./engine";
import LogGrid from "./ui/LogGrid";
import TelemetryHud from "./ui/TelemetryHud";
import { bytes } from "./ui/format";

/** File types offered in the file picker. Others can still be dropped. */
const ACCEPTED_TYPES = ".jsonl,.ndjson,.json,.log,.txt,.csv,.gz,.logfmt";

/**
 * The whole app: header with an open button, the stats bar, and below them
 * either the drop zone, opening progress, an error, or the log view. A file can
 * be dropped anywhere on the page.
 */
export default function App() {
  const [dragging, setDragging] = createSignal(false);
  let picker!: HTMLInputElement;

  /** Opens the first dropped file, if any. */
  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer?.files?.[0];
    if (file) void openFile(file);
  };

  /** Progress through the current phase, from 0 to 100, or 0 if the total is unknown. */
  const percent = () => {
    const p = engine.progress();
    return p.bytesTotal ? Math.min(100, (100 * p.bytesDone) / p.bytesTotal) : 0;
  };

  /** One line describing what is happening while a file opens. */
  const progressText = () => {
    const p = engine.progress();
    const action = engine.phase() === "decompress" ? "Unpacking to local storage" : "Indexing";
    const total = p.bytesTotal ? ` of ${bytes(p.bytesTotal)}` : "";
    return `${action} · ${bytes(p.bytesDone)}${total} · ${p.mbPerSec.toFixed(0)} MB/s`;
  };

  return (
    <div
      class="flex h-full flex-col gap-3 p-4"
      onDragOver={(event) => {
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
    >
      <header class="flex items-center gap-4">
        <h1 class="text-lg font-semibold tracking-tight">
          byte<span class="text-sky-400">sift</span>
        </h1>
        <span class="text-sm text-zinc-500">
          Local-first log analysis. Nothing leaves this tab.
        </span>
        <a class="ml-auto text-sm text-zinc-400 hover:text-sky-400" href="./bench.html">
          Speed test
        </a>
        <button
          class="rounded-md bg-sky-600 px-3 py-1.5 text-sm font-medium text-white
            hover:bg-sky-500"
          onClick={() => picker.click()}
        >
          Open log file
        </button>
        <input
          ref={picker}
          type="file"
          class="hidden"
          accept={ACCEPTED_TYPES}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            if (file) void openFile(file);
            event.currentTarget.value = "";
          }}
        />
      </header>

      <TelemetryHud />

      <Switch>
        <Match when={engine.phase() === "decompress" || engine.phase() === "index"}>
          <div class="rounded-md border border-zinc-800 bg-zinc-900 p-4">
            <div class="mb-2 text-sm text-zinc-400">{progressText()}</div>
            <div class="h-1.5 overflow-hidden rounded bg-zinc-800">
              <div
                class="h-full bg-sky-500 transition-[width]"
                style={{ width: `${percent()}%` }}
              />
            </div>
          </div>
        </Match>
        <Match when={engine.phase() === "error"}>
          <div class="rounded-md border border-red-900 bg-red-950/40 p-4 text-sm text-red-300">
            {engine.error()}
          </div>
        </Match>
        <Match when={engine.phase() === "ready"}>
          <LogGrid />
        </Match>
        <Match when={engine.phase() === "idle"}>
          <div
            class="flex flex-1 items-center justify-center rounded-md border-2 border-dashed
              text-zinc-500"
            classList={{
              "border-sky-500 text-sky-300": dragging(),
              "border-zinc-800": !dragging(),
            }}
          >
            <div class="text-center">
              <p class="text-base">Drop a .jsonl, logfmt, .csv or .gz log file here</p>
              <p class="mt-1 text-sm text-zinc-600">
                It is read from your disk in place. No upload, no server.
              </p>
            </div>
          </div>
        </Match>
      </Switch>
    </div>
  );
}
