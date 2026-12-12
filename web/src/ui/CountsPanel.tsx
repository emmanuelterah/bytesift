import { For, Match, Show, Switch } from "solid-js";
import { engine, type CountState } from "../engine";
import type { FieldCounts } from "../protocol/messages";
import {
  closeCounts,
  conditionFor,
  counted,
  missingCondition,
  narrowSearch,
} from "./counting";
import { count } from "./format";
import { CloseIcon } from "./icons";

/**
 * The counts panel beside the rows: the most common values of one field
 * among the matches on screen (or every row), with how many rows have
 * each. Clicking a value adds it to the search.
 */
export default function CountsPanel() {
  const state = engine.counting;
  const field = () => counted() ?? "";
  const among = () => {
    const shown = engine.shown();
    return shown
      ? `Among ${count(shown.matches)} matching ${shown.matches === 1 ? "line" : "lines"}`
      : `Among all ${count(engine.info()?.rows ?? 0)} lines`;
  };
  return (
    <aside
      class="arrive flex w-[26rem] shrink-0 flex-col border-l border-hairline bg-layer
        max-lg:w-80"
      aria-label={`Values of ${field()}`}
    >
      <header class="flex h-8 shrink-0 items-center gap-3 border-b border-hairline pr-2 pl-4">
        <h2 class="min-w-0 truncate text-meta font-semibold text-ink">
          Values of <span class="font-mono font-medium">{field()}</span>
        </h2>
        <button
          class="press ml-auto flex size-6 shrink-0 items-center justify-center rounded-full
            text-ink-2 hover:bg-raised hover:text-ink"
          onClick={() => closeCounts()}
          aria-label="Close counts"
          title="Close counts"
        >
          <CloseIcon class="size-3.5" />
        </button>
      </header>
      <div class="min-h-0 flex-1 overflow-y-auto" aria-live="polite" aria-busy={busy()}>
        <p class="px-4 pt-3 text-body text-ink-2">{among()}</p>
        <Switch>
          <Match when={only(state(), "running")}>
            {(running) => <Reading done={running().bytesDone} total={running().bytesTotal} />}
          </Match>
          <Match when={only(state(), "failed")}>
            {(failed) => (
              <p class="px-4 pt-3 text-body leading-relaxed text-error" role="alert">
                {failed().message}
              </p>
            )}
          </Match>
          <Match when={only(state(), "done")}>
            {(done) => <Values counts={done().counts} />}
          </Match>
        </Switch>
      </div>
    </aside>
  );

  function busy(): boolean {
    return state().status === "running";
  }
}

/** `state` if it has `status`, else false, for `Match`. */
function only<S extends CountState["status"]>(
  state: CountState,
  status: S,
): Extract<CountState, { status: S }> | false {
  return state.status === status ? (state as Extract<CountState, { status: S }>) : false;
}

/** Progress while records are read; quiet while memory answers. */
function Reading(props: { done: number; total: number }) {
  const share = () => (props.total > 0 ? props.done / props.total : 0);
  return (
    <div class="px-4 pt-3" role="status">
      <p class="text-body text-ink-3">
        {props.total > 0 ? `Reading records, ${Math.floor(share() * 100)}%` : "Counting"}
      </p>
      <Show when={props.total > 0}>
        <div class="mt-2 h-1 overflow-hidden rounded-full bg-hairline">
          <div
            class="h-full w-full origin-left rounded-full bg-accent"
            style={{ transform: `scaleX(${share()})` }}
          />
        </div>
      </Show>
    </div>
  );
}

/** The counted values, the rest, the rows without the field, and what it cost. */
function Values(props: { counts: FieldCounts }) {
  const c = () => props.counts;
  // Bars are drawn against the most common value, so the top one fills.
  const most = () => Math.max(1, c().values[0]?.rows ?? 0, c().missing);
  return (
    <>
      <Show when={mostlyNumbers(c())}>
        {(n) => (
          <dl class="mx-4 mt-3 grid grid-cols-3 gap-3 border-y border-hairline py-3">
            <Figure label="Smallest" value={number(n().min)} />
            <Figure label="Average" value={number(n().mean, 2)} />
            <Figure label="Largest" value={number(n().max)} />
          </dl>
        )}
      </Show>
      <Show
        when={c().values.length > 0 || c().missing > 0}
        fallback={<p class="px-4 pt-3 text-body text-ink-3">No lines to count.</p>}
      >
        <ul class="px-2 pt-2" aria-label={`Most common values of ${c().field}`}>
          <For each={c().values}>
            {(value) => (
              <ValueRow
                label={value.text}
                mono
                rows={value.rows}
                most={most()}
                condition={conditionFor(c().field, value)}
                note={value.text === "" ? "Empty text" : undefined}
              />
            )}
          </For>
          <Show when={c().missing > 0}>
            <ValueRow
              label="No value"
              rows={c().missing}
              most={most()}
              condition={missingCondition(c().field)}
            />
          </Show>
        </ul>
      </Show>
      <div class="px-4 pt-2 pb-4 text-meta leading-relaxed text-ink-3">
        <Show when={c().other > 0}>
          <p>
            {count(c().other)} more {c().other === 1 ? "line has" : "lines have"} one of{" "}
            {count(Math.max(0, c().distinct - c().values.length))} other values.
          </p>
        </Show>
        <Show when={c().uncounted > 0}>
          <p class="text-warn">
            Partial: the field has too many different values to count them all, so{" "}
            {count(c().uncounted)} {c().uncounted === 1 ? "line is" : "lines are"} left out.
          </p>
        </Show>
        <p>{cost(c())}</p>
      </div>
    </>
  );
}

/** One of the three number figures. */
function Figure(props: { label: string; value: string }) {
  return (
    <div class="min-w-0">
      <dt class="text-meta text-ink-3">{props.label}</dt>
      <dd class="truncate text-title font-semibold text-ink tabular-nums">{props.value}</dd>
    </div>
  );
}

/**
 * One value and its rows, with a bar for its share. With a `condition`,
 * clicking it adds that to the search.
 */
function ValueRow(props: {
  label: string;
  mono?: boolean;
  rows: number;
  most: number;
  condition: string | null;
  note?: string;
}) {
  const name = () => props.note ?? props.label;
  return (
    <li>
      <button
        class="press group flex w-full flex-col gap-1 rounded-[var(--radius-control)] px-2 py-1.5
          text-left enabled:hover:bg-raised disabled:cursor-default"
        disabled={props.condition === null}
        title={
          props.condition === null
            ? "This value can't be typed into a search"
            : `Search for ${props.condition}`
        }
        aria-label={`${name()}: ${count(props.rows)} lines${
          props.condition === null ? "" : ". Add to the search"
        }`}
        onClick={() => props.condition !== null && narrowSearch(props.condition)}
      >
        <span class="flex w-full items-baseline gap-3">
          <span
            class="min-w-0 flex-1 truncate"
            classList={{
              "font-mono text-log text-ink": !!props.mono && !props.note,
              "text-body text-ink-2": !props.mono || !!props.note,
            }}
          >
            {name()}
          </span>
          <span class="shrink-0 text-body text-ink-2 tabular-nums">{count(props.rows)}</span>
        </span>
        <span class="h-[3px] w-full overflow-hidden rounded-full bg-hairline" aria-hidden="true">
          <span
            class="block h-full w-full origin-left rounded-full bg-[var(--bar-faint)]
              group-enabled:group-hover:bg-ink-3"
            style={{ transform: `scaleX(${props.rows / props.most})` }}
          />
        </span>
      </button>
    </li>
  );
}

/**
 * The number figures, when at least half the rows with the field hold a
 * number. Below that, the numbers are stray ids or codes that happen to be
 * digits, and their average would mislead.
 */
function mostlyNumbers(c: FieldCounts): FieldCounts["numbers"] {
  const present = c.rows - c.missing;
  return c.numbers && c.numbers.count * 2 >= present ? c.numbers : undefined;
}

/**
 * A number for people: grouped, with at most `decimals` decimals, or in
 * powers of ten when it's too large or too small to read that way.
 */
function number(n: number, decimals = 4): string {
  const size = Math.abs(n);
  if (size >= 1e15 || (size > 0 && size < 1e-4)) return n.toExponential(3);
  return n.toLocaleString("en-GB", { maximumFractionDigits: decimals });
}

/** What the count cost: memory alone, or records read. */
function cost(c: FieldCounts): string {
  const ms = c.elapsedMs;
  const time = ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
  if (c.read === 0) return `Counted from memory in ${time}.`;
  if (c.fromMemory === 0) return `Read ${count(c.read)} records in ${time}.`;
  return `${count(c.fromMemory)} from memory and ${count(c.read)} records read, in ${time}.`;
}
