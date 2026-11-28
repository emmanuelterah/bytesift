import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { engine, fetchRows } from "../engine";
import type { RowView } from "../protocol/messages";
import { count } from "./format";

/**
 * Height of one row in pixels. Must match `h-[22px]` and `leading-[22px]` on the
 * row element. Fixed sizes live in CSS classes, not inline styles, because
 * Solid writes constant styles as a style="" attribute, which the production
 * security policy blocks.
 */
const ROW_HEIGHT = 22;
/** Lines fetched per request. */
const PAGE_SIZE = 200;
/** Most pages kept in memory. Pages furthest from the view are dropped first. */
const MAX_CACHED_PAGES = 50;

/** Pages of lines fetched for one opened file. */
interface PageCache {
  /** Which opened file these pages belong to (see `engine.generation`). */
  generation: number;
  pages: Map<number, RowView[]>;
}

/**
 * The scrolling list of log lines.
 *
 * Browsers cap how tall an element can be (roughly 17 to 33 million pixels), and
 * 20 million lines would need 440 million. So the position is kept as a line
 * number, a small pool of row elements is reused, and the scrollbar is drawn
 * here, mapping its position straight onto the line number.
 */
export default function LogGrid() {
  let viewport!: HTMLDivElement;
  let track!: HTMLDivElement;
  const [height, setHeight] = createSignal(600);
  const [topRow, setTopRow] = createSignal(0);
  const [cache, setCache] = createSignal<PageCache>({ generation: -1, pages: new Map() });
  // Pages being fetched, for the current file only. Replaced on every open, so a
  // fetch for an older file can never clear an entry belonging to a newer one.
  let inFlight = new Set<number>();
  const [loadError, setLoadError] = createSignal<string | null>(null);

  const totalRows = () => engine.info()?.rows ?? 0;
  const visibleRows = createMemo(() => Math.max(1, Math.floor(height() / ROW_HEIGHT)));
  const lastTopRow = () => Math.max(0, totalRows() - visibleRows());
  const clamp = (row: number) => Math.min(Math.max(0, row), lastTopRow());
  const firstShown = () => Math.floor(topRow());

  // Start fresh whenever a new file finishes opening.
  createEffect(
    on(engine.generation, (generation) => {
      setCache({ generation, pages: new Map() });
      inFlight = new Set();
      setLoadError(null);
      setTopRow(0);
    }),
  );

  // Fetch the pages the view needs, plus one page either side.
  createEffect(() => {
    if (totalRows() === 0) return;
    const { generation, pages } = cache();
    const fetching = inFlight;
    const firstPage = Math.floor(firstShown() / PAGE_SIZE);
    const lastPage = Math.floor((firstShown() + visibleRows()) / PAGE_SIZE);
    for (let page = firstPage - 1; page <= lastPage + 1; page++) {
      const exists = page >= 0 && page * PAGE_SIZE < totalRows();
      if (!exists || pages.has(page) || fetching.has(page)) continue;
      fetching.add(page);
      fetchRows(page * PAGE_SIZE, PAGE_SIZE)
        .then((rows) =>
          // Merge into the latest cache, not the one this fetch started from:
          // other pages may have arrived meanwhile.
          setCache((latest) => {
            if (latest.generation !== generation) return latest; // An older file.
            const merged = new Map(latest.pages).set(page, rows);
            dropFarPages(merged, Math.floor(firstShown() / PAGE_SIZE));
            return { generation, pages: merged };
          }),
        )
        .catch((err: unknown) => {
          if (cache().generation !== generation) return;
          setLoadError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => fetching.delete(page));
    }
  });

  /** Lines currently in view, each with its text once its page has arrived. */
  const shownRows = createMemo(() => {
    const { pages } = cache();
    const rows: { row: number; view?: RowView }[] = [];
    const end = Math.min(totalRows(), firstShown() + visibleRows() + 1);
    for (let row = firstShown(); row < end; row++) {
      rows.push({ row, view: pages.get(Math.floor(row / PAGE_SIZE))?.[row % PAGE_SIZE] });
    }
    return rows;
  });

  onMount(() => {
    const observer = new ResizeObserver(() => setHeight(viewport.clientHeight));
    observer.observe(viewport);
    onCleanup(() => observer.disconnect());
  });

  /** Moves the view by the wheel or trackpad distance, converted to lines. */
  const onWheel = (event: WheelEvent) => {
    event.preventDefault();
    const pixels =
      event.deltaMode === 1
        ? event.deltaY * ROW_HEIGHT
        : event.deltaMode === 2
          ? event.deltaY * height()
          : event.deltaY;
    setTopRow((row) => clamp(row + pixels / ROW_HEIGHT));
  };

  /** Moves the view with the keyboard: arrows, j/k, Page Up/Down, Space, Home, End. */
  const onKey = (event: KeyboardEvent) => {
    const steps: Record<string, number> = {
      ArrowDown: 1,
      j: 1,
      ArrowUp: -1,
      k: -1,
      PageDown: visibleRows(),
      " ": visibleRows(),
      PageUp: -visibleRows(),
    };
    const step = steps[event.key];
    if (event.key === "Home") setTopRow(0);
    else if (event.key === "End") setTopRow(lastTopRow());
    else if (step !== undefined) setTopRow((row) => clamp(Math.floor(row) + step));
    else return;
    event.preventDefault();
  };

  // ---- the scrollbar
  /** Thumb height in pixels: proportional to the share of lines in view, 24 at least. */
  const thumbHeight = () => {
    const trackHeight = track?.clientHeight ?? height();
    return Math.max(24, totalRows() ? (trackHeight * visibleRows()) / totalRows() : trackHeight);
  };
  /** Thumb offset from the top of the track, in pixels. */
  const thumbTop = () => {
    const free = (track?.clientHeight ?? height()) - thumbHeight();
    return lastTopRow() ? (topRow() / lastTopRow()) * free : 0;
  };
  /** Moves the view so the thumb, held `grabOffset` pixels below its top, sits at `clientY`. */
  const dragTo = (clientY: number, grabOffset: number) => {
    const rect = track.getBoundingClientRect();
    const free = rect.height - thumbHeight();
    const fraction = free > 0 ? (clientY - rect.top - grabOffset) / free : 0;
    setTopRow(clamp(Math.round(fraction * lastTopRow())));
  };
  /** Starts dragging the thumb; follows the pointer until it is released. */
  const onThumbDown = (event: PointerEvent) => {
    event.preventDefault();
    const grab = event.clientY - (event.currentTarget as HTMLElement).getBoundingClientRect().top;
    const move = (e: PointerEvent) => dragTo(e.clientY, grab);
    const release = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", release);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", release);
  };
  /** Jumps the view so the thumb centres where the track was clicked. */
  const onTrackDown = (event: PointerEvent) => {
    if (event.target === track) dragTo(event.clientY, thumbHeight() / 2);
  };

  return (
    <div class="flex min-h-0 flex-1 flex-col gap-2">
      <Show when={loadError()}>
        <div
          class="rounded-md border border-red-900 bg-red-950/40 px-3 py-2 text-sm
            text-red-300"
        >
          Some lines could not be loaded: {loadError()}
        </div>
      </Show>
      <div
        class="flex min-h-0 flex-1 overflow-hidden rounded-md border border-zinc-800
          bg-zinc-900"
      >
        <div
          ref={viewport}
          class="relative min-w-0 flex-1 overflow-hidden font-mono text-[12.5px] outline-none
            focus-visible:ring-1 focus-visible:ring-sky-600"
          tabindex="0"
          onWheel={onWheel}
          onKeyDown={onKey}
          aria-label={`Log lines, ${count(totalRows())} in total`}
        >
          <For each={shownRows()}>
            {(item, i) => (
              <div
                class="absolute right-0 left-0 flex h-[22px] whitespace-pre leading-[22px]
                  hover:bg-zinc-800/60"
                style={{ top: `${i() * ROW_HEIGHT}px` }}
              >
                <span class="w-24 shrink-0 select-none pr-3 text-right text-zinc-600">
                  {item.row + 1}
                </span>
                <span class="truncate text-zinc-300" classList={{ "text-zinc-700": !item.view }}>
                  {item.view ? item.view.text : "…"}
                </span>
              </div>
            )}
          </For>
        </div>
        <div
          ref={track}
          class="relative w-3 shrink-0 border-l border-zinc-800 bg-zinc-950"
          onPointerDown={onTrackDown}
        >
          <div
            class="absolute right-0.5 left-0.5 cursor-grab rounded bg-zinc-600 hover:bg-zinc-500"
            style={{ top: `${thumbTop()}px`, height: `${thumbHeight()}px` }}
            onPointerDown={onThumbDown}
          />
        </div>
      </div>
    </div>
  );
}

/**
 * Removes the pages furthest from `nearPage` until at most MAX_CACHED_PAGES
 * remain. Changes `pages` in place.
 */
function dropFarPages(pages: Map<number, RowView[]>, nearPage: number): void {
  if (pages.size <= MAX_CACHED_PAGES) return;
  const byDistance = [...pages.keys()].sort(
    (a, b) => Math.abs(b - nearPage) - Math.abs(a - nearPage),
  );
  for (const page of byDistance.slice(0, pages.size - MAX_CACHED_PAGES)) pages.delete(page);
}
