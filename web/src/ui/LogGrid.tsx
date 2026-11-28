import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount } from "solid-js";
import { engine, fetchRows } from "../engine";
import type { RowView } from "../protocol/messages";
import { count } from "./format";

/**
 * Virtual log grid with its own scroll model (decision D8).
 *
 * No element is ever as tall as the data: browsers cap element height at
 * ~17-33M px, and 20M rows x 22 px would be 440M px. Position is `topRow`, a
 * row index; a pool of row elements is reused; and the scrollbar is our own,
 * mapping thumb position linearly to `topRow`.
 */

// Keep in sync with h-[22px] / leading-[22px] on the row element. Constant
// sizes live in classes, never in `style`: Solid compiles constant styles into
// a style="" attribute, which the production CSP (style-src 'self') blocks.
const ROW_H = 22;
const PAGE = 200;
const MAX_PAGES = 50;

export default function LogGrid() {
  let viewport!: HTMLDivElement;
  let track!: HTMLDivElement;
  const [height, setHeight] = createSignal(600);
  const [topRow, setTopRow] = createSignal(0);
  const [pages, setPages] = createSignal(new Map<number, RowView[]>());
  const inFlight = new Set<number>();

  const total = () => engine.info()?.rows ?? 0;
  const visible = createMemo(() => Math.max(1, Math.floor(height() / ROW_H)));
  const maxTop = () => Math.max(0, total() - visible());
  const clamp = (r: number) => Math.min(Math.max(0, r), maxTop());
  const first = () => Math.floor(topRow());

  // Reset on every newly opened file.
  createEffect(
    on(engine.generation, () => {
      setPages(new Map());
      inFlight.clear();
      setTopRow(0);
    }),
  );

  // Load the pages the viewport needs, plus one on each side.
  createEffect(() => {
    if (total() === 0) return;
    const firstPage = Math.floor(first() / PAGE);
    const lastPage = Math.floor((first() + visible()) / PAGE);
    const gen = engine.generation();
    for (let p = firstPage - 1; p <= lastPage + 1; p++) {
      if (p < 0 || p * PAGE >= total() || pages().has(p) || inFlight.has(p)) continue;
      inFlight.add(p);
      fetchRows(p * PAGE, PAGE)
        .then((rows) => {
          if (gen !== engine.generation()) return;
          setPages((old) => {
            const next = new Map(old);
            next.set(p, rows);
            // Simple LRU: drop the pages furthest from the viewport.
            if (next.size > MAX_PAGES) {
              const keys = [...next.keys()].sort(
                (a, b) => Math.abs(b - firstPage) - Math.abs(a - firstPage),
              );
              for (const k of keys.slice(0, next.size - MAX_PAGES)) next.delete(k);
            }
            return next;
          });
        })
        .finally(() => inFlight.delete(p));
    }
  });

  const rowsInView = createMemo(() => {
    const out: { row: number; view?: RowView }[] = [];
    const start = first();
    const end = Math.min(total(), start + visible() + 1);
    for (let r = start; r < end; r++) {
      out.push({ row: r, view: pages().get(Math.floor(r / PAGE))?.[r % PAGE] });
    }
    return out;
  });

  onMount(() => {
    const ro = new ResizeObserver(() => setHeight(viewport.clientHeight));
    ro.observe(viewport);
    onCleanup(() => ro.disconnect());
  });

  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const px = e.deltaMode === 1 ? e.deltaY * ROW_H : e.deltaMode === 2 ? e.deltaY * height() : e.deltaY;
    setTopRow((t) => clamp(t + px / ROW_H));
  };

  const onKey = (e: KeyboardEvent) => {
    const step: Record<string, number> = {
      ArrowDown: 1, j: 1, ArrowUp: -1, k: -1,
      PageDown: visible(), " ": visible(), PageUp: -visible(),
    };
    if (e.key === "Home") setTopRow(0);
    else if (e.key === "End") setTopRow(maxTop());
    else if (e.key in step) setTopRow((t) => clamp(Math.floor(t) + step[e.key]!));
    else return;
    e.preventDefault();
  };

  // ---- custom scrollbar
  const thumbH = () => {
    const t = track?.clientHeight ?? height();
    return Math.max(24, total() ? (t * visible()) / total() : t);
  };
  const thumbY = () => {
    const free = (track?.clientHeight ?? height()) - thumbH();
    return maxTop() ? (topRow() / maxTop()) * free : 0;
  };
  const dragTo = (clientY: number, grabOffset: number) => {
    const rect = track.getBoundingClientRect();
    const free = rect.height - thumbH();
    const frac = free > 0 ? (clientY - rect.top - grabOffset) / free : 0;
    setTopRow(clamp(Math.round(frac * maxTop())));
  };
  const onThumbDown = (e: PointerEvent) => {
    e.preventDefault();
    const grab = e.clientY - (e.currentTarget as HTMLElement).getBoundingClientRect().top;
    const move = (ev: PointerEvent) => dragTo(ev.clientY, grab);
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const onTrackDown = (e: PointerEvent) => {
    if (e.target === track) dragTo(e.clientY, thumbH() / 2);
  };

  return (
    <div class="flex min-h-0 flex-1 overflow-hidden rounded-md border border-zinc-800 bg-zinc-900">
      <div
        ref={viewport}
        class="relative min-w-0 flex-1 overflow-hidden font-mono text-[12.5px] outline-none focus-visible:ring-1 focus-visible:ring-sky-600"
        tabindex="0"
        onWheel={onWheel}
        onKeyDown={onKey}
        aria-label={`Log rows, ${count(total())} total`}
      >
        <For each={rowsInView()}>
          {(item, i) => (
            <div
              class="absolute right-0 left-0 flex h-[22px] whitespace-pre leading-[22px] hover:bg-zinc-800/60"
              style={{ top: `${i() * ROW_H}px` }}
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
          style={{ top: `${thumbY()}px`, height: `${thumbH()}px` }}
          onPointerDown={onThumbDown}
        />
      </div>
    </div>
  );
}
