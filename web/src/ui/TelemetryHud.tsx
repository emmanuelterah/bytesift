import { For } from "solid-js";
import { engine } from "../engine";
import { bytes, count } from "./format";
import { requestsSinceLoad } from "./networkAudit";

/** One labelled figure in the stats bar. `tone` colours the value. */
function Badge(props: { label: string; value: string; tone?: "good" | "warn" }) {
  return (
    <div class="flex flex-col rounded-md border border-zinc-800 bg-zinc-900 px-3 py-1.5">
      <span class="text-[11px] uppercase tracking-wide text-zinc-500">{props.label}</span>
      <span
        class="font-mono text-sm"
        classList={{
          "text-emerald-400": props.tone === "good",
          "text-amber-400": props.tone === "warn",
        }}
      >
        {props.value}
      </span>
    </div>
  );
}

/**
 * The stats bar: figures about the open file, plus the count of requests that
 * could carry data off the page, which shows green at 0 and amber otherwise.
 */
export default function TelemetryHud() {
  /** The figures for the open file, or none if no file is open. */
  const figures = () => {
    const file = engine.info();
    if (!file) return [];
    const mbPerSec = file.size / 1048576 / Math.max(file.indexMs / 1000, 1e-3);
    const size = file.compressedSize
      ? `${bytes(file.size)} (gz ${bytes(file.compressedSize)})`
      : bytes(file.size);
    return [
      { label: "File", value: file.name },
      { label: "Size", value: size },
      { label: "Format", value: file.format },
      { label: "Rows", value: count(file.rows) },
      { label: "Shards", value: String(file.shards) },
      { label: "Index time", value: `${file.indexMs.toFixed(0)} ms` },
      { label: "Ingest", value: `${mbPerSec.toFixed(0)} MB/s` },
      { label: "Index heap", value: bytes(file.indexBytes) },
      { label: "WASM memory", value: bytes(file.wasmBytes) },
    ];
  };
  return (
    <div class="flex flex-wrap gap-2">
      <For each={figures()}>{(f) => <Badge label={f.label} value={f.value} />}</For>
      <Badge
        label="Network since load"
        value={`${requestsSinceLoad()} requests`}
        tone={requestsSinceLoad() === 0 ? "good" : "warn"}
      />
    </div>
  );
}
