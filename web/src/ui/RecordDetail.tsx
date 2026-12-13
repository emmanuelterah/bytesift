import { For, Show } from "solid-js";
import { engine, keptFields } from "../engine";
import type { RowView } from "../protocol/messages";
import { showCounts } from "./counting";
import { count } from "./format";
import { fileName } from "./files";
import { CloseIcon } from "./icons";
import { asWritten } from "./searchTokens";

/**
 * The inspector beside the rows: the selected record in full, with its real
 * line breaks, then its kept fields; clicking a field's name counts its
 * values. `view` is undefined while the record is still loading.
 */
export default function RecordDetail(props: {
  row: number;
  view: RowView | undefined;
  onClose: () => void;
}) {
  const reading = () => engine.fields().status === "reading";
  /** "Row 12", or with several files, "Row 12 of app.jsonl". */
  const title = () => {
    const file = props.view?.file;
    const of = file === undefined ? "" : ` of ${fileName(file)}`;
    return `Row ${count(props.row + 1)}${of}`;
  };
  return (
    <aside
      class="arrive flex w-[26rem] shrink-0 flex-col border-l border-hairline bg-layer
        max-lg:w-80"
      aria-label={`${title()} in full`}
    >
      <header class="flex h-8 shrink-0 items-center gap-3 border-b border-hairline pr-2 pl-4">
        <h2 class="min-w-0 truncate text-meta font-semibold text-ink">{title()}</h2>
        <span class="ml-auto truncate text-meta text-ink-3">Up and down move between rows</span>
        <button
          class="press flex size-6 shrink-0 items-center justify-center rounded-full text-ink-2
            hover:bg-raised hover:text-ink"
          onClick={() => props.onClose()}
          aria-label="Close (Escape)"
          title="Close (Escape)"
        >
          <CloseIcon class="size-3.5" />
        </button>
      </header>
      <div class="min-h-0 flex-1 overflow-y-auto">
        <Show when={props.view?.truncated}>
          <p class="px-4 pt-3 text-body text-warn">
            Cut short: the record is longer than shown here.
          </p>
        </Show>
        <pre
          class="px-4 py-3 font-mono text-log leading-relaxed whitespace-pre-wrap
            text-ink [overflow-wrap:anywhere]"
        >
          {props.view ? props.view.text : "Loading"}
        </pre>
        <Show when={keptFields().length > 0}>
          <dl class="mx-4 border-t border-hairline py-3">
            <For each={keptFields()}>
              {(field, i) => (
                <div class="flex gap-3 py-1 leading-5">
                  <dt class="w-24 shrink-0 truncate text-body text-ink-2">
                    <button
                      class="max-w-full truncate rounded-sm text-left underline-offset-2
                        hover:text-ink hover:underline"
                      title={`Count the values of ${field.name}`}
                      onClick={() => showCounts(asWritten(field.name))}
                    >
                      {field.name}
                    </button>
                  </dt>
                  <dd class="min-w-0 font-mono text-log text-ink [overflow-wrap:anywhere]">
                    {props.view?.fields[i()] ?? (reading() ? "…" : "–")}
                  </dd>
                </div>
              )}
            </For>
          </dl>
        </Show>
      </div>
    </aside>
  );
}
