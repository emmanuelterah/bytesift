import { createSignal, For, Show } from "solid-js";
import { chooseFields, engine } from "../engine";
import { MAX_KEPT_FIELDS, STORED_KINDS } from "../protocol/messages";

/**
 * The fields button and its panel: every field found when the file opened,
 * with how often it appears and how it would be stored, or why it can't be.
 * Ticking up to eight and applying refills the kept fields in the background.
 */
export default function FieldPicker() {
  const [open, setOpen] = createSignal(false);
  const [picked, setPicked] = createSignal<Set<number>>(new Set());
  const [problem, setProblem] = createSignal<string | null>(null);

  const candidates = () => engine.info()?.candidates ?? [];
  const sampled = () => engine.info()?.sampled ?? 0;
  const kept = () => {
    const state = engine.fields();
    return state.status === "none" ? [] : state.kept;
  };
  const busy = () => engine.fields().status === "reading";

  /** Opens with the kept fields ticked. */
  const show = () => {
    setPicked(new Set(kept()));
    setProblem(null);
    setOpen(true);
  };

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

  const apply = async () => {
    try {
      // In the order shown: the order fields were found in the file.
      await chooseFields([...picked()].sort((a, b) => a - b));
      setOpen(false);
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div class="relative">
      <button
        class="rounded-md border border-zinc-700 px-2.5 py-1 text-xs text-zinc-300
          hover:border-sky-600 hover:text-sky-300"
        onClick={() => (open() ? setOpen(false) : show())}
        disabled={candidates().length === 0}
        title="Choose which fields are kept in memory"
      >
        Fields {kept().length}/{MAX_KEPT_FIELDS}
      </button>
      <Show when={open()}>
        <div
          class="absolute top-full right-0 z-20 mt-1 w-[30rem] rounded-md border border-zinc-700
            bg-zinc-900 p-3 text-sm shadow-xl"
          onKeyDown={(e) => e.key === "Escape" && setOpen(false)}
        >
          <p class="mb-2 text-xs text-zinc-500">
            Kept fields fill the level colours now, and power searches later. Up to{" "}
            {MAX_KEPT_FIELDS}; found in the first {sampled().toLocaleString("en-US")} records.
          </p>
          <ul class="max-h-80 overflow-y-auto">
            <For each={candidates()}>
              {(c, i) => {
                const keepable = c.kind !== 255;
                const full = () => !picked().has(i()) && picked().size >= MAX_KEPT_FIELDS;
                const share = () => (sampled() ? Math.round((100 * c.present) / sampled()) : 0);
                return (
                  <li class="flex items-center gap-2 py-0.5">
                    <input
                      type="checkbox"
                      class="accent-sky-500"
                      checked={picked().has(i())}
                      disabled={!keepable || full()}
                      onChange={() => toggle(i())}
                      aria-label={`Keep ${c.name}`}
                    />
                    <span class="min-w-0 flex-1 truncate font-mono text-zinc-200">{c.name}</span>
                    <span class="w-10 text-right text-xs text-zinc-500">{share()}%</span>
                    <span
                      class="w-56 text-xs leading-4"
                      classList={{ "text-zinc-400": keepable, "text-zinc-600": !keepable }}
                    >
                      {keepable ? STORED_KINDS[c.kind] : `can't keep: ${c.refusal}`}
                    </span>
                  </li>
                );
              }}
            </For>
          </ul>
          <Show when={problem()}>
            <p class="mt-2 text-xs text-red-300">{problem()}</p>
          </Show>
          <div class="mt-3 flex items-center justify-end gap-2">
            <Show when={busy()}>
              <span class="mr-auto text-xs text-zinc-500">Still reading the current fields…</span>
            </Show>
            <button
              class="rounded-md px-3 py-1 text-xs text-zinc-400 hover:text-zinc-200"
              onClick={() => setOpen(false)}
            >
              Cancel
            </button>
            <button
              class="rounded-md bg-sky-600 px-3 py-1 text-xs font-medium text-white
                hover:bg-sky-500 disabled:opacity-40"
              disabled={unchanged()}
              onClick={() => void apply()}
            >
              Apply
            </button>
          </div>
        </div>
      </Show>
    </div>
  );
}
