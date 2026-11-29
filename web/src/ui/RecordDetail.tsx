import { For, Show } from "solid-js";
import { engine, keptFields } from "../engine";
import type { RowView } from "../protocol/messages";
import { count } from "./format";

/**
 * The selected record in full, with its real line breaks, and its kept
 * fields. `view` is undefined while the record is still loading.
 */
export default function RecordDetail(props: {
  row: number;
  view: RowView | undefined;
  onClose: () => void;
}) {
  const reading = () => engine.fields().status === "reading";
  return (
    <section
      class="flex h-64 shrink-0 flex-col rounded-md border border-zinc-800 bg-zinc-900"
      aria-label={`Row ${props.row + 1} in full`}
    >
      <header class="flex items-center gap-3 border-b border-zinc-800 px-3 py-1.5 text-xs">
        <span class="font-medium text-zinc-300">Row {count(props.row + 1)}</span>
        <Show when={props.view?.truncated}>
          <span class="text-amber-400">cut short: the record is longer than shown</span>
        </Show>
        <button
          class="ml-auto text-zinc-500 hover:text-zinc-200"
          onClick={() => props.onClose()}
          title="Close (Esc)"
        >
          Close
        </button>
      </header>
      <div class="flex min-h-0 flex-1">
        <pre
          class="min-w-0 flex-1 overflow-auto whitespace-pre-wrap break-all px-3 py-2 font-mono
            text-[12.5px] text-zinc-200"
        >
          {props.view ? props.view.text : "Loading…"}
        </pre>
        <Show when={keptFields().length > 0}>
          <dl
            class="w-80 shrink-0 overflow-auto border-l border-zinc-800 px-3 py-2 text-xs
              leading-5"
          >
            <For each={keptFields()}>
              {(field, i) => (
                <div class="flex gap-2">
                  <dt class="w-24 shrink-0 truncate text-zinc-500">{field.name}</dt>
                  <dd class="min-w-0 break-all font-mono text-zinc-300">
                    {props.view?.fields[i()] ?? (reading() ? "…" : "—")}
                  </dd>
                </div>
              )}
            </For>
          </dl>
        </Show>
      </div>
    </section>
  );
}
