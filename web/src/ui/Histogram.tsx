import { createEffect, createSignal, For, on, Show } from "solid-js";
import { engine, fetchHistogram, runSearch } from "../engine";
import type { HistogramView } from "../protocol/messages";
import { count } from "./format";
import { searchText, setSearchText } from "./searchText";

/** Bars across the histogram. */
const BUCKETS = 120;
/** The bars' drawing height, in SVG units; the SVG stretches to fit. */
const TALL = 100;

/** The last time range the histogram added, so a new one replaces it. */
const [added, setAdded] = createSignal<{ before: string; after: string } | null>(null);

/**
 * Lines over time, or the shown search's matches over time, with errors in
 * red on top. Drag across it to search a time range: an `@ts` range is added
 * to the search, replacing one added before. Counts come from the kept
 * timestamp field, so the histogram waits for fields to be stored.
 */
export default function Histogram() {
  const [view, setView] = createSignal<HistogramView | null>(null);
  const [unavailable, setUnavailable] = createSignal<string | null>(null);
  const [drag, setDrag] = createSignal<{ from: number; to: number } | null>(null);
  let svg!: SVGSVGElement;

  const fieldsRun = () => {
    const state = engine.fields();
    return state.status === "ready" ? state.run : 0;
  };

  // Fetch again for each file, set of kept fields, and shown search.
  createEffect(
    on([engine.generation, fieldsRun, () => engine.shown()?.run], ([, run, search]) => {
      if (run === 0) {
        setView(null);
        setUnavailable(null);
        return;
      }
      fetchHistogram(BUCKETS, search)
        .then((reply) => {
          // A newer file, field set or search has taken over meanwhile.
          if (fieldsRun() !== run || engine.shown()?.run !== search) return;
          setView(reply.histogram);
          setUnavailable(reply.unavailable ?? null);
        })
        .catch((err: unknown) => {
          setView(null);
          setUnavailable(err instanceof Error ? err.message : String(err));
        });
    }),
  );

  const peak = () => Math.max(1, ...(view()?.counts ?? [0]));
  const height = (n: number) => (n / peak()) * TALL;

  /** The bucket under a pointer, from its position across the SVG. */
  const bucketAt = (event: PointerEvent) => {
    const v = view();
    if (!v) return 0;
    const box = svg.getBoundingClientRect();
    const share = (event.clientX - box.left) / Math.max(1, box.width);
    return Math.min(v.counts.length - 1, Math.max(0, Math.floor(share * v.counts.length)));
  };

  const onDown = (event: PointerEvent) => {
    if (!view() || event.button !== 0) return;
    svg.setPointerCapture(event.pointerId);
    const b = bucketAt(event);
    setDrag({ from: b, to: b });
  };
  const onMove = (event: PointerEvent) => {
    const d = drag();
    if (d) setDrag({ from: d.from, to: bucketAt(event) });
  };
  const onUp = () => {
    const d = drag();
    const v = view();
    setDrag(null);
    if (!d || !v) return;
    const first = Math.min(d.from, d.to);
    const last = Math.max(d.from, d.to);
    searchRange(v.start + first * v.width, v.start + (last + 1) * v.width);
  };

  return (
    <Show
      when={view()}
      fallback={
        <Show when={unavailable()}>
          <div class="text-xs text-zinc-600">No histogram: {unavailable()}</div>
        </Show>
      }
    >
      {(v) => (
        <div class="flex flex-col gap-1">
          <div class="flex items-baseline justify-between text-[11px] text-zinc-500">
            <span>
              {engine.shown() ? "Matches" : "Lines"} over time, {span(v().width)} a bar ·{" "}
              <span class="text-red-400">errors</span> on top · drag to search a time range
            </span>
            <span>
              <Show when={searchText() === added()?.after}>
                <button class="mr-3 text-sky-400 hover:text-sky-300" onClick={clearRange}>
                  Clear time range
                </button>
              </Show>
              up to {count(peak())} a bar
              <Show when={v().untimed > 0}> · {count(v().untimed)} without a time</Show>
            </span>
          </div>
          <svg
            ref={svg}
            class="h-16 w-full cursor-crosshair touch-none select-none rounded bg-zinc-900/60"
            viewBox={`0 0 ${v().counts.length} ${TALL}`}
            preserveAspectRatio="none"
            role="img"
            aria-label={`${engine.shown() ? "Matches" : "Lines"} over time`}
            onPointerDown={onDown}
            onPointerMove={onMove}
            onPointerUp={onUp}
            onPointerCancel={() => setDrag(null)}
          >
            <For each={v().counts}>
              {(n, i) => (
                <g>
                  <title>
                    {label(v().start + i() * v().width, v().width)}: {count(n)}{" "}
                    {n === 1 ? "line" : "lines"}, {count(v().errors[i()] ?? 0)} errors
                  </title>
                  <rect x={i()} y={0} width={1} height={TALL} class="fill-transparent" />
                  <rect
                    x={i() + 0.08}
                    y={TALL - height(n)}
                    width={0.84}
                    height={height(n)}
                    class="fill-sky-700"
                  />
                  <rect
                    x={i() + 0.08}
                    y={TALL - height(v().errors[i()] ?? 0)}
                    width={0.84}
                    height={height(v().errors[i()] ?? 0)}
                    class="fill-red-500"
                  />
                </g>
              )}
            </For>
            <Show when={drag()}>
              {(d) => (
                <rect
                  x={Math.min(d().from, d().to)}
                  y={0}
                  width={Math.abs(d().to - d().from) + 1}
                  height={TALL}
                  class="pointer-events-none fill-sky-400/25"
                />
              )}
            </Show>
          </svg>
          <div class="flex justify-between font-mono text-[10.5px] text-zinc-600">
            <span>{label(v().start, v().width)}</span>
            <span>{label(v().start + v().counts.length * v().width, v().width)} UTC</span>
          </div>
        </div>
      )}
    </Show>
  );
}

/**
 * Searches `[from, to)` milliseconds: the search box's text AND an `@ts`
 * range, replacing a range this histogram added before.
 */
function searchRange(from: number, to: number) {
  const text = searchText();
  const last = added();
  const before = last && text === last.after ? last.before : text.trim();
  const [start, end] = [new Date(from).toISOString(), new Date(to).toISOString()];
  const range = `@ts >= "${start}" AND @ts < "${end}"`;
  // Brackets keep an OR in the earlier text from swallowing the range.
  const after = before ? `(${before}) AND ${range}` : range;
  setAdded({ before, after });
  setSearchText(after);
  runSearch(after);
}

/** Takes away the time range the histogram added, and searches again. */
function clearRange() {
  const last = added();
  if (!last) return;
  const before = last.before;
  setAdded(null);
  setSearchText(before);
  runSearch(before);
}

/** A moment, as precisely as bars `width` ms wide need: `2026-11-28 08:00:30`. */
function label(ms: number, width: number): string {
  const iso = new Date(ms).toISOString().replace("T", " ").replace("Z", "");
  return width % 1000 === 0 ? iso.slice(0, 19) : iso;
}

/** A bar's width in words: `30 s`, `5 min`, `2 h`, `1 day`. */
function span(width: number): string {
  const units: [number, string][] = [
    [86_400_000, "day"],
    [3_600_000, "h"],
    [60_000, "min"],
    [1_000, "s"],
  ];
  for (const [ms, unit] of units) {
    if (width >= ms && width % ms === 0) {
      const n = width / ms;
      return unit === "day" ? `${n} ${n === 1 ? "day" : "days"}` : `${n} ${unit}`;
    }
  }
  return `${width} ms`;
}
