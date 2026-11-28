import { createSignal, Match, Show, Switch } from "solid-js";
import { engine, openFile } from "./engine";
import LogGrid from "./ui/LogGrid";
import TelemetryHud from "./ui/TelemetryHud";
import { bytes } from "./ui/format";

export default function App() {
  const [dragging, setDragging] = createSignal(false);
  let input!: HTMLInputElement;

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    const f = e.dataTransfer?.files?.[0];
    if (f) openFile(f);
  };

  const pct = () => {
    const p = engine.progress();
    return p.bytesTotal ? Math.min(100, (100 * p.bytesDone) / p.bytesTotal) : 0;
  };

  return (
    <div
      class="flex h-full flex-col gap-3 p-4"
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
    >
      <header class="flex items-center gap-4">
        <h1 class="text-lg font-semibold tracking-tight">
          byte<span class="text-sky-400">sift</span>
        </h1>
        <span class="text-sm text-zinc-500">Local-first log analysis. Nothing leaves this tab.</span>
        <button
          class="ml-auto rounded-md bg-sky-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-sky-500"
          onClick={() => input.click()}
        >
          Open log file
        </button>
        <input
          ref={input}
          type="file"
          class="hidden"
          accept=".jsonl,.ndjson,.json,.log,.txt,.csv,.gz,.logfmt"
          onChange={(e) => {
            const f = e.currentTarget.files?.[0];
            if (f) openFile(f);
            e.currentTarget.value = "";
          }}
        />
      </header>

      <TelemetryHud />

      <Switch>
        <Match when={engine.phase() === "decompress" || engine.phase() === "index"}>
          <div class="rounded-md border border-zinc-800 bg-zinc-900 p-4">
            <div class="mb-2 text-sm text-zinc-400">
              {engine.phase() === "decompress" ? "Decompressing to local storage" : "Indexing"} ·{" "}
              {bytes(engine.progress().bytesDone)}
              <Show when={engine.progress().bytesTotal}> of {bytes(engine.progress().bytesTotal)}</Show> ·{" "}
              {engine.progress().mbPerSec.toFixed(0)} MB/s
            </div>
            <div class="h-1.5 overflow-hidden rounded bg-zinc-800">
              <div class="h-full bg-sky-500 transition-[width]" style={{ width: `${pct()}%` }} />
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
            class="flex flex-1 items-center justify-center rounded-md border-2 border-dashed text-zinc-500"
            classList={{ "border-sky-500 text-sky-300": dragging(), "border-zinc-800": !dragging() }}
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
