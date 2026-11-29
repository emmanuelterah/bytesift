import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Index,
  on,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { engine, fetchHistogram, runSearch } from "../engine";
import type { HistogramView } from "../protocol/messages";
import { count } from "./format";
import { searchText, setSearchText } from "./searchText";

/** Bars across the timeline. */
const BUCKETS = 120;
/**
 * Heights in pixels: the main plot, shorter on short windows, then the gap,
 * the error lane and the time axis.
 */
const TALL_PLOT = 128;
const SHORT_PLOT = 80;
const GAP = 12;
const LANE = 28;
const AXIS = 22;
/** Room on the left for the count labels. */
const GUTTER = 44;
/** Room above the plot for the top count label. */
const HEAD = 8;
/** Windows this short or shorter get the shorter plot. */
const SHORT_WINDOW = "(max-height: 820px)";
/** Told to screen readers with the chart. */
const KEYS = "Use the arrow keys to read each bar, and Enter to search its time.";

/** The last time range the timeline added, so a new one replaces it. */
const [added, setAdded] = createSignal<{ before: string; after: string } | null>(null);

/**
 * Lines over time, or a search's matches over time, with errors in a lane of
 * their own below. When a search is shown, its matches are the bars, on their
 * own scale, and the whole file stays as a faint outline for its shape. Hover
 * or use the arrow keys to read a bar; drag across bars, or press Enter on one,
 * to search that time range. Counts come from the kept timestamp field, so the
 * timeline waits for the fields to be stored.
 */
export default function Histogram() {
  const [fileView, setFileView] = createSignal<HistogramView | null>(null);
  const [matchView, setMatchView] = createSignal<HistogramView | null>(null);
  const [unavailable, setUnavailable] = createSignal<string | null>(null);
  const [cursor, setCursor] = createSignal<number | null>(null);
  const [drag, setDrag] = createSignal<{ from: number; to: number } | null>(null);
  const [width, setWidth] = createSignal(800);
  const short = matchMedia(SHORT_WINDOW);
  const [plot, setPlot] = createSignal(short.matches ? SHORT_PLOT : TALL_PLOT);
  const onShort = () => setPlot(short.matches ? SHORT_PLOT : TALL_PLOT);
  short.addEventListener("change", onShort);
  onCleanup(() => short.removeEventListener("change", onShort));
  const total = () => HEAD + plot() + GAP + LANE + AXIS;
  let box!: HTMLDivElement;
  let svg!: SVGSVGElement;

  const fieldsRun = () => {
    const state = engine.fields();
    return state.status === "ready" ? state.run : 0;
  };

  // The whole file's counts: again for each file and set of kept fields.
  createEffect(
    on([engine.generation, fieldsRun], ([, run]) => {
      setFileView(null);
      setUnavailable(null);
      if (run === 0) return;
      fetchHistogram(BUCKETS)
        .then((reply) => {
          if (fieldsRun() !== run) return;
          setFileView(reply.histogram);
          setUnavailable(reply.unavailable ?? null);
        })
        .catch((err: unknown) => setUnavailable(err instanceof Error ? err.message : String(err)));
    }),
  );

  // The shown search's counts, on the same bars.
  createEffect(
    on([fieldsRun, () => engine.shown()?.run], ([run, search]) => {
      if (run === 0 || search === undefined) {
        setMatchView(null);
        return;
      }
      fetchHistogram(BUCKETS, search)
        .then((reply) => {
          if (fieldsRun() !== run || engine.shown()?.run !== search) return;
          setMatchView(reply.histogram);
        })
        .catch(() => setMatchView(null));
    }),
  );

  onMount(() => {
    const observer = new ResizeObserver(() => setWidth(Math.max(320, box.clientWidth)));
    observer.observe(box);
    onCleanup(() => observer.disconnect());
  });

  const searching = () => matchView() !== null;
  /** What the bars show: the matches while a search is shown, otherwise the file. */
  const shown = () => matchView() ?? fileView();
  const buckets = () => shown()?.counts.length ?? BUCKETS;
  const barWidth = () => (width() - GUTTER) / buckets();
  // At least 2, so the middle gridline is a whole number.
  const top = createMemo(() => niceCeiling(Math.max(2, ...(shown()?.counts ?? [0]))));
  const errorTop = createMemo(() => niceCeiling(Math.max(1, ...(shown()?.errors ?? [0]))));
  const anyErrors = () => (shown()?.errors ?? []).some((n) => n > 0);

  /** The file's shape, as a stepped line scaled to the plot: context, not a scale. */
  const outline = createMemo(() => {
    const file = fileView();
    if (!file || !searching()) return "";
    const peak = Math.max(1, ...file.counts);
    const w = barWidth();
    let d = "";
    file.counts.forEach((n, i) => {
      const y = plot() - (n / peak) * plot() * 0.96;
      d += `${i === 0 ? "M" : "L"}${GUTTER + i * w},${y}L${GUTTER + (i + 1) * w},${y}`;
    });
    return d;
  });

  /** The bucket under a pointer. */
  const bucketAt = (event: PointerEvent) => {
    const rect = svg.getBoundingClientRect();
    const x = event.clientX - rect.left - GUTTER;
    return Math.min(buckets() - 1, Math.max(0, Math.floor(x / barWidth())));
  };
  const onDown = (event: PointerEvent) => {
    if (!shown() || event.button !== 0) return;
    svg.setPointerCapture(event.pointerId);
    const b = bucketAt(event);
    setDrag({ from: b, to: b });
  };
  const onMove = (event: PointerEvent) => {
    if (!shown()) return;
    const b = bucketAt(event);
    setCursor(b);
    const d = drag();
    if (d) setDrag({ from: d.from, to: b });
  };
  const onUp = () => {
    const d = drag();
    setDrag(null);
    if (d) searchBuckets(Math.min(d.from, d.to), Math.max(d.from, d.to));
  };
  const onKey = (event: KeyboardEvent) => {
    if (!shown()) return;
    const at = cursor();
    const step: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1 };
    if (step[event.key] !== undefined) {
      const start = at ?? (event.key === "ArrowLeft" ? buckets() : -1);
      setCursor(Math.min(buckets() - 1, Math.max(0, start + step[event.key]!)));
    } else if (event.key === "Home") setCursor(0);
    else if (event.key === "End") setCursor(buckets() - 1);
    else if (event.key === "Enter" && at !== null) searchBuckets(at, at);
    else if (event.key === "Escape" && at !== null) setCursor(null);
    else return;
    event.preventDefault();
  };

  /** Searches the time covered by buckets `first` to `last`, inclusive. */
  const searchBuckets = (first: number, last: number) => {
    const v = shown();
    if (v) searchRange(v.start + first * v.width, v.start + (last + 1) * v.width);
  };

  /** One line on what's under the cursor, the drag, or the whole timeline. */
  const readout = () => {
    const v = shown();
    if (!v) return "";
    const d = drag();
    if (d && d.from !== d.to) {
      const [a, b] = [Math.min(d.from, d.to), Math.max(d.from, d.to)];
      return `${clock(v.start + a * v.width, v.width)} to ${clock(
        v.start + (b + 1) * v.width,
        v.width,
      )}: release to search this time`;
    }
    const at = cursor();
    if (at !== null) {
      const from = clock(v.start + at * v.width, v.width);
      const to = clock(v.start + (at + 1) * v.width, v.width);
      const n = v.counts[at] ?? 0;
      const errors = v.errors[at] ?? 0;
      const fileN = fileView()?.counts[at] ?? 0;
      const what = searching()
        ? `${count(n)} ${n === 1 ? "match" : "matches"} of ${count(fileN)} lines`
        : `${count(n)} ${n === 1 ? "line" : "lines"}`;
      return `${from} to ${to}: ${what}, ${count(errors)} ${errors === 1 ? "error" : "errors"}`;
    }
    const total = v.counts.reduce((a, b) => a + b, 0);
    const busiest = v.counts.indexOf(Math.max(...v.counts));
    const noun = searching() ? (total === 1 ? "match" : "matches") : "lines";
    return total === 0
      ? `No ${noun} with a time`
      : `${count(total)} ${noun}, most at ${clock(v.start + busiest * v.width, v.width)}`;
  };

  const ticks = createMemo(() => {
    const v = shown();
    return v ? timeTicks(v.start, v.width * v.counts.length, width() - GUTTER) : [];
  });
  /** Labels near either edge hang inward, so none is cut off. */
  const tickAnchor = (at: number, k: number, n: number) =>
    k === 0 && at < GUTTER + 24 ? "start" : k === n - 1 && at > width() - 24 ? "end" : "middle";
  const x = (ms: number) => {
    const v = shown();
    return v ? GUTTER + ((ms - v.start) / (v.width * v.counts.length)) * (width() - GUTTER) : 0;
  };

  return (
    <section
      class="rounded-panel border border-hairline bg-layer px-4 pt-3 pb-2"
      aria-label="Timeline"
    >
      <div class="flex h-6 items-center gap-4">
        <h2 class="text-[13px] font-semibold text-ink">Timeline</h2>
        <Show when={shown()}>
          <div class="flex items-center gap-4 text-[12px] text-ink-2">
            <Show
              when={searching()}
              fallback={<Legend swatch="bg-[var(--bar)]">Lines</Legend>}
            >
              <Legend swatch="bg-accent">Matches</Legend>
              <span class="flex items-center gap-1.5">
                <svg viewBox="0 0 12 8" class="h-2 w-3" aria-hidden="true">
                  <path
                    d="M0 4h12"
                    stroke-width="1.5"
                    stroke-dasharray="3 2"
                    class="stroke-[var(--bar-faint)]"
                  />
                </svg>
                All lines, shape only
              </span>
            </Show>
            <Legend swatch="bg-error">Errors</Legend>
          </div>
        </Show>
        <span
          class="ml-auto truncate text-[12.5px] text-ink"
          classList={{ "text-ink-2": cursor() === null && drag() === null }}
        >
          {readout()}
        </span>
        <Show when={added() && searchText() === added()?.after}>
          <button
            class="press h-7 shrink-0 rounded-full border border-hairline px-3 text-[12px]
              text-ink hover:border-hairline-strong hover:bg-raised"
            onClick={clearRange}
          >
            Clear time range
          </button>
        </Show>
      </div>
      <div ref={box} class="mt-2">
        <Show
          when={shown()}
          fallback={
            <Placeholder message={placeholder(unavailable())} short={plot() === SHORT_PLOT} />
          }
        >
          {(v) => (
            <svg
              ref={svg}
              width={width()}
              height={total()}
              viewBox={`0 0 ${width()} ${total()}`}
              class="block cursor-crosshair touch-none rounded-inner select-none"
              tabindex="0"
              role="img"
              aria-label={`${searching() ? "Matches" : "Lines"} over time. ${readout()}. ${KEYS}`}
              onPointerDown={onDown}
              onPointerMove={onMove}
              onPointerUp={onUp}
              onPointerLeave={() => drag() === null && setCursor(null)}
              onPointerCancel={() => setDrag(null)}
              onKeyDown={onKey}
            >
              <g transform={`translate(0 ${HEAD})`}>
                <For each={[0, 0.5, 1]}>
                  {(f) => (
                    <>
                      <line
                        x1={GUTTER}
                        x2={width()}
                        y1={plot() - f * plot() + 0.5}
                        y2={plot() - f * plot() + 0.5}
                        class={f === 0 ? "stroke-[var(--axis)]" : "stroke-[var(--grid)]"}
                      />
                      <text
                        x={GUTTER - 10}
                        y={plot() - f * plot() + 4}
                        text-anchor="end"
                        class="fill-ink-3 text-[11px]"
                      >
                        {compact(top() * f)}
                      </text>
                    </>
                  )}
                </For>
                <Index each={v().counts}>
                  {(n, i) => (
                    <rect
                      x={GUTTER + i * barWidth() + barGap(barWidth()) / 2}
                      y={0}
                      width={Math.max(1, barWidth() - barGap(barWidth()))}
                      height={plot()}
                      rx={1.5}
                      class="bar"
                      classList={{ "fill-accent": searching(), "fill-[var(--bar)]": !searching() }}
                      style={{ transform: `scaleY(${n() / top()})` }}
                    />
                  )}
                </Index>
                <Show when={outline()}>
                  <path
                    d={outline()}
                    fill="none"
                    stroke-width="1.25"
                    stroke-dasharray="3 3"
                    class="pointer-events-none stroke-[var(--bar-faint)]"
                  />
                </Show>
                <line
                  x1={GUTTER}
                  x2={width()}
                  y1={plot() + GAP + LANE + 0.5}
                  y2={plot() + GAP + LANE + 0.5}
                  class="stroke-[var(--axis)]"
                />
                <text
                  x={GUTTER - 10}
                  y={plot() + GAP + LANE - 2}
                  text-anchor="end"
                  class="fill-ink-3 text-[11px]"
                >
                  Errors
                </text>
                <Show
                  when={anyErrors()}
                  fallback={
                    <text x={GUTTER} y={plot() + GAP + LANE - 8} class="fill-ink-3 text-[11px]">
                      None
                    </text>
                  }
                >
                  <Index each={v().errors}>
                    {(n, i) => (
                      <rect
                        x={GUTTER + i * barWidth() + barGap(barWidth()) / 2}
                        y={plot() + GAP}
                        width={Math.max(1, barWidth() - barGap(barWidth()))}
                        height={LANE}
                        rx={1}
                        class="bar fill-error"
                        style={{ transform: `scaleY(${n() / errorTop()})` }}
                      />
                    )}
                  </Index>
                </Show>
                <For each={ticks()}>
                  {(tick, k) => (
                    <>
                      <line
                        x1={x(tick.at) + 0.5}
                        x2={x(tick.at) + 0.5}
                        y1={plot() + GAP + LANE + 1}
                        y2={plot() + GAP + LANE + 5}
                        class="stroke-[var(--axis)]"
                      />
                      <text
                        x={x(tick.at)}
                        y={total() - HEAD - 4}
                        text-anchor={tickAnchor(x(tick.at), k(), ticks().length)}
                        class="fill-ink-3 text-[11px]"
                      >
                        {tick.label}
                      </text>
                    </>
                  )}
                </For>
                <Show when={cursor() !== null && drag() === null}>
                  <rect
                    x={GUTTER + cursor()! * barWidth()}
                    y={0}
                    width={barWidth()}
                    height={plot() + GAP + LANE}
                    class="pointer-events-none fill-[var(--hover-tint)]"
                  />
                </Show>
                <Show when={drag()}>
                  {(d) => (
                    <rect
                      x={GUTTER + Math.min(d().from, d().to) * barWidth()}
                      y={0}
                      width={(Math.abs(d().to - d().from) + 1) * barWidth()}
                      height={plot() + GAP + LANE}
                      rx={4}
                      class="pointer-events-none fill-accent-wash stroke-accent"
                      stroke-width="1"
                    />
                  )}
                </Show>
              </g>
            </svg>
          )}
        </Show>
      </div>
      <Show when={shown()}>
        {(v) => (
          <p class="mt-1 flex justify-between text-[11.5px] text-ink-3">
            <span>
              {dateWords(v().start, v().start + v().width * v().counts.length)}, in UTC.{" "}
              {spanWords(v().width)} a bar.
            </span>
            <Show when={v().untimed > 0}>
              <span>
                {count(v().untimed)} {v().untimed === 1 ? "line has" : "lines have"} no time
              </span>
            </Show>
          </p>
        )}
      </Show>
    </section>
  );
}

/** A legend entry: a small swatch and its name. */
function Legend(props: { swatch: string; children: string }) {
  return (
    <span class="flex items-center gap-1.5">
      <span class={`inline-block h-2 w-2.5 rounded-[2px] ${props.swatch}`} aria-hidden="true" />
      {props.children}
    </span>
  );
}

/**
 * Holds the timeline's place, so nothing moves when it arrives. The heights
 * are the chart's, tall and short: a constant style would be blocked by the
 * security policy.
 */
function Placeholder(props: { message: string; short: boolean }) {
  return (
    <div
      class="flex items-center justify-center rounded-inner bg-raised"
      classList={{ "h-[198px]": !props.short, "h-[150px]": props.short }}
    >
      <p class="max-w-md px-6 text-center text-[12.5px] text-ink-3">{props.message}</p>
    </div>
  );
}

/** Why there's no timeline yet, or at all. */
function placeholder(unavailable: string | null): string {
  if (unavailable) return `No timeline for this file: ${unavailable}`;
  const state = engine.fields();
  if (state.status === "failed") return "No timeline: the kept fields couldn't be read.";
  return "The timeline appears once the kept fields are read.";
}

/** Gap between bars: a fifth of a bar, between 1 and 3 pixels. */
const barGap = (w: number) => Math.min(3, Math.max(1, w * 0.2));

/** The smallest of 1, 2, 2.5 or 5 times a power of ten at or above `n`. */
function niceCeiling(n: number): number {
  const power = 10 ** Math.floor(Math.log10(n));
  for (const step of [1, 2, 2.5, 5, 10]) if (step * power >= n) return step * power;
  return 10 * power;
}

/** Like `0`, `850`, `12k`, `2.5k`, `1.2M`. */
function compact(n: number): string {
  if (n >= 1e6) return `${trim(n / 1e6)}M`;
  if (n >= 1e3) return `${trim(n / 1e3)}k`;
  return trim(n);
}
const trim = (n: number) => String(Number(n.toFixed(1)));

/** Tick spacings to choose from, in milliseconds. */
const TICK_STEPS = [
  1e3, 5e3, 15e3, 30e3, 60e3, 5 * 60e3, 15 * 60e3, 30 * 60e3, 3600e3, 3 * 3600e3, 6 * 3600e3,
  12 * 3600e3, 86400e3, 7 * 86400e3,
];

/** Round times across `span` ms from `start`, about one per 90 pixels of `pixels`. */
function timeTicks(start: number, span: number, pixels: number): { at: number; label: string }[] {
  const wanted = Math.max(2, Math.floor(pixels / 90));
  const step = TICK_STEPS.find((s) => span / s <= wanted) ?? TICK_STEPS[TICK_STEPS.length - 1]!;
  const ticks: { at: number; label: string }[] = [];
  for (let at = Math.ceil(start / step) * step; at <= start + span; at += step) {
    ticks.push({ at, label: tickLabel(at, step) });
  }
  return ticks;
}

/** `09:00`, `09:00:30` or `28 Nov`, as precise as the spacing needs. */
function tickLabel(ms: number, step: number): string {
  const iso = new Date(ms).toISOString();
  if (step >= 86400e3) return dayMonth(ms);
  return step < 60e3 ? iso.slice(11, 19) : iso.slice(11, 16);
}

/** A moment, as precisely as bars `width` ms wide need: `11:10`, `11:10:30`. */
function clock(ms: number, width: number): string {
  const iso = new Date(ms).toISOString();
  if (width >= 86400e3) return dayMonth(ms);
  return width % 60e3 === 0 ? iso.slice(11, 16) : iso.slice(11, 19);
}

const dayMonth = (ms: number) =>
  new Date(ms).toLocaleDateString("en-GB", { timeZone: "UTC", day: "numeric", month: "short" });

/** `28 November 2026`, or `28 to 29 November 2026` across days. */
function dateWords(from: number, to: number): string {
  const long = (ms: number) =>
    new Date(ms).toLocaleDateString("en-GB", {
      timeZone: "UTC",
      day: "numeric",
      month: "long",
      year: "numeric",
    });
  const [a, b] = [long(from), long(to - 1)];
  if (a === b) return a;
  const day = (ms: number) => new Date(ms).getUTCDate();
  const sameMonth = a.slice(a.indexOf(" ")) === b.slice(b.indexOf(" "));
  return sameMonth ? `${day(from)} to ${b}` : `${a} to ${b}`;
}

/** A bar's width in words: `30 seconds`, `5 minutes`, `1 hour`, `2 days`. */
function spanWords(width: number): string {
  const units: [number, string][] = [
    [86_400_000, "day"],
    [3_600_000, "hour"],
    [60_000, "minute"],
    [1_000, "second"],
  ];
  for (const [ms, unit] of units) {
    if (width >= ms && width % ms === 0) {
      const n = width / ms;
      return `${n} ${unit}${n === 1 ? "" : "s"}`;
    }
  }
  return `${width} ms`;
}

/**
 * Searches `[from, to)` milliseconds: the search field's text AND an `@ts`
 * range, replacing a range this timeline added before.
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

/** Takes away the time range the timeline added, and searches again. */
function clearRange() {
  const last = added();
  if (!last) return;
  const before = last.before;
  setAdded(null);
  setSearchText(before);
  runSearch(before);
}
