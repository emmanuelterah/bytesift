import { createSignal, For, Show } from "solid-js";
import { chooseFields, engine } from "../engine";
import { MAX_KEPT_FIELDS, STORED_KINDS } from "../protocol/messages";
import { showCounts } from "./counting";
import Popover from "./Popover";
import { asWritten } from "./searchTokens";

/**
 * The "Choose fields" button and its panel: every field found when the file
 * opened, with how often it appears and how it would be stored, or why it
 * can't be. Keeping up to eight refills the kept fields in the background.
 * Count, beside any field, shows its values among the matches.
 */
export default function FieldPicker() {
  const [picked, setPicked] = createSignal<Set<number>>(new Set());
  const [problem, setProblem] = createSignal<string | null>(null);

  const candidates = () => engine.info()?.candidates ?? [];
  const sampled = () => engine.info()?.sampled ?? 0;
  const kept = () => {
    const state = engine.fields();
    return state.status === "none" ? [] : state.kept;
  };
  const busy = () => engine.fields().status === "reading";

  const toggle = (i: number) =>
    setPicked((now) => {
      const next = new Set(now);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });

  const unchanged = () => {
    const now = new Set(kept());
    return now.size === picked().size && [...picked()].every((i) => now.has(i));
  };

  const apply = async (close: () => void) => {
    try {
      // In the order shown: the order fields were found in the file.
      await chooseFields([...picked()].sort((a, b) => a - b));
      close();
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Popover
      label={`Choose fields`}
      title="Choose which fields are kept in memory, as columns and for fast searches"
      disabled={candidates().length === 0}
      width="w-[32rem]"
      onOpen={() => {
        setPicked(new Set(kept()));
        setProblem(null);
      }}
    >
      {(close) => (
        <div class="flex flex-col">
          <div class="px-3 pt-3 pb-2">
            <p class="text-body font-semibold text-ink">Kept fields</p>
            <p class="mt-1 text-body leading-relaxed text-ink-2">
              Kept fields become columns, colour the levels, and make searches on them
              instant. Keep up to {MAX_KEPT_FIELDS}; {picked().size} chosen. Found in the
              first {sampled().toLocaleString("en-US")} records.
            </p>
          </div>
          <ul class="max-h-[min(20rem,40vh)] overflow-y-auto px-1">
            <For each={candidates()}>
              {(c, i) => {
                const keepable = c.kind !== 255;
                const full = () => !picked().has(i()) && picked().size >= MAX_KEPT_FIELDS;
                const share = () => (sampled() ? Math.round((100 * c.present) / sampled()) : 0);
                return (
                  <li class="flex items-center gap-1">
                    <label
                      class="flex h-8 min-w-0 flex-1 items-center gap-3 rounded-inner px-2"
                      classList={{
                        "cursor-pointer hover:bg-[var(--hover-tint)]": keepable && !full(),
                        "opacity-60": !keepable || full(),
                      }}
                    >
                      <input
                        type="checkbox"
                        class="size-3.5 accent-[var(--accent)]"
                        checked={picked().has(i())}
                        disabled={!keepable || full()}
                        onChange={() => toggle(i())}
                      />
                      <span class="min-w-0 flex-1 truncate font-mono text-log text-ink">
                        {c.name}
                      </span>
                      <span class="w-10 text-right text-meta text-ink-3">{share()}%</span>
                      <span class="w-44 truncate text-meta text-ink-2">
                        {keepable ? STORED_KINDS[c.kind] : `Can't keep: ${c.refusal}`}
                      </span>
                    </label>
                    <button
                      class="press h-7 shrink-0 rounded-full px-2.5 text-meta text-ink-2
                        hover:bg-raised hover:text-ink"
                      title={`Count the values of ${c.name} among the lines shown`}
                      aria-label={`Count the values of ${c.name}`}
                      onClick={() => {
                        showCounts(asWritten(c.name));
                        close();
                      }}
                    >
                      Count
                    </button>
                  </li>
                );
              }}
            </For>
          </ul>
          <Show when={problem()}>
            <p class="px-3 pt-2 text-body text-error">{problem()}</p>
          </Show>
          <div
            class="mt-1 flex items-center justify-end gap-2 border-t border-hairline px-2 pt-2
              pb-1"
          >
            <Show when={busy()}>
              <span class="mr-auto pl-1 text-meta text-ink-3">
                Still reading the current fields
              </span>
            </Show>
            <button
              class="press h-8 rounded-full px-3.5 text-body text-ink-2 hover:bg-raised
                hover:text-ink"
              onClick={() => close()}
            >
              Cancel
            </button>
            <button
              class="press h-8 rounded-full bg-accent px-4 text-body font-medium
                text-on-accent hover:bg-accent-hover disabled:opacity-40"
              disabled={unchanged() || picked().size === 0}
              onClick={() => void apply(close)}
            >
              Keep these fields
            </button>
          </div>
        </div>
      )}
    </Popover>
  );
}
