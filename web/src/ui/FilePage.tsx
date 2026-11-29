import { For, type JSX, Show } from "solid-js";
import { engine, keptFields } from "../engine";
import { STORED_KINDS } from "../protocol/messages";
import FieldPicker from "./FieldPicker";
import { bytes, count, FORMAT_NAMES } from "./format";
import { requestsSinceLoad } from "./networkAudit";
import { showPage } from "./pages";
import { runScrollTest, scrollTestReady } from "./ScrollTest";

/**
 * The File page: what bytesift knows about the open file and what it costs,
 * the fields kept in memory, and the two speed tests. It scrolls on its own
 * when the window is short.
 */
export default function FilePage() {
  const facts = (): [string, string][] => {
    const file = engine.info();
    if (!file) return [];
    const unpacked: [string, string][] = file.compressedSize
      ? [["Unpacked from", bytes(file.compressedSize)]]
      : [];
    return [
      ["Name", file.name],
      ["Size", bytes(file.size)],
      ...unpacked,
      ["Format", FORMAT_NAMES[file.format]],
      ["Rows", count(file.rows)],
    ];
  };
  const costs = (): [string, string][] => {
    const file = engine.info();
    if (!file) return [];
    const seconds = Math.max(file.indexMs / 1000, 1e-3);
    const state = engine.fields();
    const engineBytes = state.status === "ready" ? state.ready.wasmBytes : file.wasmBytes;
    const fieldBytes =
      state.status === "ready"
        ? bytes(state.ready.fieldBytes)
        : state.status === "reading"
          ? "Still reading"
          : state.status === "failed"
            ? "Couldn't be read"
            : "None kept";
    return [
      ["Workers", String(file.shards)],
      ["Indexed in", `${count(Math.round(file.indexMs))} ms`],
      ["Indexing speed", `${(file.size / 1048576 / seconds).toFixed(0)} MB/s`],
      ["Index memory", bytes(file.indexBytes)],
      ["Kept fields memory", fieldBytes],
      ["Engine memory", bytes(engineBytes)],
      ["Requests since the page loaded", count(requestsSinceLoad())],
    ];
  };

  const startScrollTest = () => {
    showPage("lines");
    // Two frames: the rows are on screen and measured before the test starts.
    requestAnimationFrame(() => requestAnimationFrame(() => void runScrollTest()));
  };

  return (
    <div class="min-h-0 flex-1 overflow-y-auto">
      <div class="arrive mx-auto flex max-w-3xl flex-col gap-6 pb-2">
        <Panel title="This file">
          <Facts rows={facts()} />
        </Panel>
        <Panel title="What it costs">
          <Facts rows={costs()} />
        </Panel>
        <Panel
          title="Kept in memory"
          action={<FieldPicker />}
          note="Kept fields become columns, colour the levels, and make searches on them instant."
        >
          <Show
            when={keptFields().length > 0}
            fallback={<p class="text-[12.5px] text-ink-3">No fields are kept.</p>}
          >
            <ul class="grid grid-cols-1 gap-x-8 sm:grid-cols-2">
              <For each={keptFields()}>
                {(field) => (
                  <li
                    class="flex items-baseline justify-between gap-4 border-b border-hairline
                      py-2"
                  >
                    <span class="truncate font-mono text-[12.5px] text-ink">{field.name}</span>
                    <span class="shrink-0 text-[12px] text-ink-2">{STORED_KINDS[field.kind]}</span>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </Panel>
        <Panel title="Measure">
          <div class="flex flex-col divide-y divide-hairline">
            <Measure
              name="Scroll test"
              about="Scrolls this file's lines for about 16 seconds and measures how smooth
                it is."
            >
              <button
                class="press h-8 shrink-0 rounded-full border border-hairline px-4 text-[12.5px]
                  text-ink hover:border-hairline-strong hover:bg-raised disabled:opacity-40"
                disabled={!scrollTestReady()}
                onClick={startScrollTest}
              >
                Run scroll test
              </button>
            </Measure>
            <Measure
              name="Reading speed"
              about="Measures how fast this browser reads a large file from your disk, on its
                own page."
            >
              <a
                class="press flex h-8 shrink-0 items-center rounded-full border border-hairline
                  px-4 text-[12.5px] text-ink hover:border-hairline-strong hover:bg-raised"
                href="./bench.html"
              >
                Open speed test
              </a>
            </Measure>
          </div>
        </Panel>
      </div>
    </div>
  );
}

/** A titled panel on the File page, with an optional action at its top right. */
function Panel(props: {
  title: string;
  note?: string;
  action?: JSX.Element;
  children: JSX.Element;
}) {
  return (
    <section class="rounded-panel border border-hairline bg-layer px-6 pt-5 pb-4">
      <div class="mb-3 flex items-start gap-4">
        <div class="min-w-0 flex-1">
          <h2 class="text-[15px] font-semibold tracking-tight text-ink">{props.title}</h2>
          <Show when={props.note}>
            <p class="mt-1 text-[12.5px] text-ink-2">{props.note}</p>
          </Show>
        </div>
        {props.action}
      </div>
      {props.children}
    </section>
  );
}

/** Name and value pairs in two columns, which become one on narrow windows. */
function Facts(props: { rows: [string, string][] }) {
  return (
    <dl class="grid grid-cols-1 gap-x-8 sm:grid-cols-2">
      <For each={props.rows}>
        {([name, value]) => (
          <div class="flex items-baseline justify-between gap-4 border-b border-hairline py-2">
            <dt class="shrink-0 text-[12.5px] text-ink-2">{name}</dt>
            <dd class="min-w-0 truncate text-right text-[12.5px] text-ink" title={value}>
              {value}
            </dd>
          </div>
        )}
      </For>
    </dl>
  );
}

/** One measurement: what it does, and the control that starts it. */
function Measure(props: { name: string; about: string; children: JSX.Element }) {
  return (
    <div class="flex items-center gap-6 py-3 first:pt-0 last:pb-0">
      <div class="min-w-0 flex-1">
        <p class="text-[13px] font-medium text-ink">{props.name}</p>
        <p class="mt-0.5 text-[12.5px] text-ink-2">{props.about}</p>
      </div>
      {props.children}
    </div>
  );
}
