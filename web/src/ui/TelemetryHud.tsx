import { For, Show } from "solid-js";
import { engine } from "../engine";
import { bytes, count } from "./format";
import { requestsSinceLoad } from "./networkAudit";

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

export default function TelemetryHud() {
  const items = () => {
    const i = engine.info();
    if (!i) return [];
    const mbps = i.size / 1048576 / (i.indexMs / 1000);
    return [
      { label: "File", value: i.name },
      {
        label: "Size",
        value: i.compressedSize ? `${bytes(i.size)} (gz ${bytes(i.compressedSize)})` : bytes(i.size),
      },
      { label: "Format", value: i.format },
      { label: "Rows", value: count(i.rows) },
      { label: "Shards", value: String(i.shards) },
      { label: "Index time", value: `${i.indexMs.toFixed(0)} ms` },
      { label: "Ingest", value: `${mbps.toFixed(0)} MB/s` },
      { label: "Index heap", value: bytes(i.indexBytes) },
      { label: "WASM memory", value: bytes(i.wasmBytes) },
    ];
  };
  return (
    <div class="flex flex-wrap gap-2">
      <For each={items()}>{(it) => <Badge label={it.label} value={it.value} />}</For>
      <Show when={true}>
        <Badge
          label="Network since load"
          value={`${requestsSinceLoad()} requests`}
          tone={requestsSinceLoad() === 0 ? "good" : "warn"}
        />
      </Show>
    </div>
  );
}
