import { createSignal, For, onMount, Show } from "solid-js";
import { engine, remember, storedItems, type Stored } from "../engine";
import type { StoredItem } from "../protocol/messages";
import { bytes } from "./format";

/** Dates as people read them, in their own language and time zone. */
const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

/** Every open file can be remembered: none is the sample outage. */
export const canRemember = () => {
  const files = engine.info()?.files ?? [];
  return files.length > 0 && files.every((f) => f.rememberable);
};

/** Every open file is remembered. */
const remembered = () => {
  const files = engine.info()?.files ?? [];
  return files.length > 0 && files.every((f) => f.remembered);
};

const [stored, setStored] = createSignal<Stored | null>(null);
const [problem, setProblem] = createSignal<string | null>(null);
const [busy, setBusy] = createSignal(false);

/** Runs `work`, then lists what's stored again, showing any error. */
async function act(work: () => Promise<unknown>): Promise<void> {
  setBusy(true);
  setProblem(null);
  try {
    await work();
  } catch (err) {
    setProblem(err instanceof Error ? err.message : String(err));
  }
  try {
    setStored(await storedItems());
  } catch (err) {
    setProblem(err instanceof Error ? err.message : String(err));
  } finally {
    setBusy(false);
  }
}

/**
 * Remembers or forgets the open files: their saved index lets them open
 * nearly at once next time. Offered once their fields are stored.
 */
export function RememberButton() {
  const several = () => (engine.info()?.files.length ?? 0) > 1;
  const reading = () => engine.fields().status === "reading";
  return (
    <Show when={canRemember()}>
      <button
        class="press h-8 shrink-0 rounded-full border border-hairline px-4 text-body text-ink
          hover:border-hairline-strong hover:bg-raised disabled:opacity-40"
        disabled={busy() || reading()}
        title={reading() ? "Available once the kept fields are read" : undefined}
        onClick={() => void act(() => remember(!remembered()))}
      >
        {remembered()
          ? several()
            ? "Forget these files"
            : "Forget this file"
          : several()
            ? "Remember these files"
            : "Remember this file"}
      </button>
    </Show>
  );
}

/** What remembering does, and whether the open files are remembered. */
export function rememberNote(): string | undefined {
  if (!canRemember()) return undefined;
  const files = engine.info()?.files ?? [];
  if (files.length > 0 && files.every((f) => f.restored)) {
    return "Opened from its saved index in this browser, without reading the file again.";
  }
  if (remembered()) {
    return (
      "Its index and kept fields are saved in this browser, so it opens nearly at once " +
      "next time."
    );
  }
  return (
    "Remembering saves its index and kept fields in this browser, so it opens nearly at " +
    "once next time. Nothing is saved unless you choose to."
  );
}

/**
 * Everything bytesift keeps in this browser's private storage, largest first:
 * saved indexes and unpacked gzip files, each with its size and a way to
 * delete it.
 */
export default function StoragePanel() {
  onMount(() => void act(async () => undefined));
  const items = () => stored()?.items ?? [];
  const total = () => items().reduce((sum, i) => sum + i.bytes, 0);
  return (
    <div class="flex flex-col gap-3">
      <Show
        when={items().length > 0}
        fallback={
          <p class="text-body text-ink-3">
            {stored() ? "Nothing is stored in this browser." : "Looking…"}
          </p>
        }
      >
        <ul class="flex flex-col">
          <For each={items()}>{(item) => <Item item={item} />}</For>
        </ul>
        <div class="flex items-center gap-4">
          <p class="min-w-0 flex-1 text-meta text-ink-2 tabular-nums">
            {bytes(total())} in all
            {stored()?.quota ? `, of ${bytes(stored()!.quota!)} this browser allows` : ""}
          </p>
          <button
            class="press h-8 shrink-0 rounded-full border border-hairline px-4 text-body text-ink
              hover:border-hairline-strong hover:bg-raised disabled:opacity-40"
            disabled={busy() || items().every((i) => i.inUse)}
            onClick={() =>
              void act(() => storedItems(items().filter((i) => !i.inUse).map((i) => i.key)))
            }
          >
            Delete all
          </button>
        </div>
      </Show>
      <Show when={problem()}>
        <p class="text-body text-error" role="alert">
          {problem()}
        </p>
      </Show>
    </div>
  );
}

/** One stored item: what it is, its file, size and date, and its delete button. */
function Item(props: { item: StoredItem }) {
  const what = () =>
    !props.item.complete
      ? "Unfinished, not used"
      : props.item.kind === "index"
        ? "Saved index"
        : "Unpacked copy";
  return (
    <li class="flex items-center gap-4 border-b border-hairline py-2.5 last:border-b-0">
      <div class="min-w-0 flex-1">
        <p class="truncate text-body font-medium text-ink" title={props.item.name}>
          {props.item.name}
        </p>
        <p class="truncate text-meta text-ink-3">
          {what()}, {day.format(props.item.when)}
          {props.item.inUse ? ", in use" : ""}
        </p>
      </div>
      <span class="w-20 shrink-0 text-right text-meta text-ink-2 tabular-nums">
        {bytes(props.item.bytes)}
      </span>
      <button
        class="press h-8 shrink-0 rounded-full border border-hairline px-4 text-body text-ink
          hover:border-hairline-strong hover:bg-raised disabled:opacity-40"
        disabled={busy() || props.item.inUse}
        title={props.item.inUse ? "Close the file read from it first" : undefined}
        aria-label={`Delete ${props.item.name}'s ${what().toLowerCase()}`}
        onClick={() => void act(() => storedItems([props.item.key]))}
      >
        Delete
      </button>
    </li>
  );
}
