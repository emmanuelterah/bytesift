import { For } from "solid-js";
import { engine, keptFields } from "../engine";
import { STORED_KINDS } from "../protocol/messages";
import { bytes, count } from "./format";
import { requestsSinceLoad } from "./networkAudit";

/** One labelled figure. `tone` colours the value; `detail` shows on hover. */
function Badge(props: { label: string; value: string; tone?: "good" | "warn"; detail?: string }) {
  return (
    <div
      class="flex flex-col rounded-md border border-zinc-800 bg-zinc-900 px-3 py-1.5"
      title={props.detail}
    >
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

/** The kept fields, once ready; `undefined` until then. */
const fieldsDone = () => {
  const state = engine.fields();
  return state.status === "ready" ? state.ready : undefined;
};

/**
 * The stored-fields figure: progress while the fields fill in, then their
 * count and memory, with each field listed on hover.
 */
function storedFields(chosen: number): { label: string; value: string; detail?: string } {
  const state = engine.fields();
  const label = "Stored fields";
  switch (state.status) {
    case "none":
      return { label, value: chosen === 0 ? "none" : "…" };
    case "reading": {
      const percent = state.bytesTotal ? (100 * state.bytesDone) / state.bytesTotal : 0;
      return { label, value: `${chosen} · reading ${Math.min(99, percent).toFixed(0)}%` };
    }
    case "failed":
      return { label, value: "failed", detail: state.message };
    case "ready": {
      const { fields, fieldBytes, fieldsMs } = state.ready;
      const lines = fields.map((f) => {
        const missing = f.missing ? `, ${count(f.missing)} missing` : "";
        return `${f.name} (${STORED_KINDS[f.kind] ?? "?"}${missing})`;
      });
      lines.push(`Read in ${(fieldsMs / 1000).toFixed(1)} s`);
      return { label, value: `${fields.length} · ${bytes(fieldBytes)}`, detail: lines.join("\n") };
    }
  }
}

/** Figures about the open file, and the request count: green at 0, else amber. */
export default function TelemetryHud() {
  const figures = (): { label: string; value: string; detail?: string }[] => {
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
      storedFields(keptFields().length),
      {
        label: "WASM memory",
        value: bytes(fieldsDone()?.wasmBytes ?? file.wasmBytes),
      },
    ];
  };
  return (
    <div class="flex flex-wrap gap-2">
      <For each={figures()}>
        {(f) => <Badge label={f.label} value={f.value} detail={f.detail} />}
      </For>
      <Badge
        label="Network since load"
        value={`${requestsSinceLoad()} requests`}
        tone={requestsSinceLoad() === 0 ? "good" : "warn"}
      />
    </div>
  );
}
