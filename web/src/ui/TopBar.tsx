import { For, Show } from "solid-js";
import { engine, keptFields } from "../engine";
import { STORED_KINDS, type Format } from "../protocol/messages";
import { bytes, count } from "./format";
import { AutoIcon, MoonIcon, SunIcon } from "./icons";
import { requestsSinceLoad } from "./networkAudit";
import Popover from "./Popover";
import { runScrollTest, scrollTestReady } from "./ScrollTest";
import { type Appearance, appearance, setAppearance } from "./theme";

/** Shown on hover over the privacy line. */
const PRIVACY_NOTE =
  "Counts requests since the page loaded that could carry data off it. " +
  "The security policy blocks them as well.";

/** The formats, as people name them. */
const FORMAT_NAMES: Record<Format, string> = {
  jsonl: "JSON lines",
  logfmt: "logfmt",
  csv: "CSV",
  text: "plain text",
};

/**
 * The bar across the top: the name, the open file in one line, the privacy
 * promise, file details, the appearance, and the main action.
 */
export default function TopBar(props: { onOpen: () => void }) {
  const summary = () => {
    const file = engine.info();
    if (!file) return "";
    const unpacked = file.compressedSize ? `, unpacked from ${bytes(file.compressedSize)}` : "";
    const format = FORMAT_NAMES[file.format];
    return `${count(file.rows)} rows, ${bytes(file.size)} of ${format}${unpacked}`;
  };
  return (
    <header class="flex h-14 shrink-0 items-center gap-4 border-b border-hairline px-6">
      <span class="text-[15px] font-semibold tracking-tight text-ink">bytesift</span>
      <Show when={engine.phase() === "ready" && engine.info()}>
        {(file) => (
          <div class="flex min-w-0 items-baseline gap-3">
            <span class="h-4 w-px self-center bg-hairline" aria-hidden="true" />
            <span class="truncate text-[13px] font-medium text-ink" title={file().name}>
              {file().name}
            </span>
            <span class="hidden truncate text-[12.5px] text-ink-2 lg:inline">{summary()}</span>
          </div>
        )}
      </Show>
      <div class="ml-auto flex shrink-0 items-center gap-2">
        <Privacy />
        <Show when={engine.phase() === "ready"}>
          <Popover label="File details" width="w-[22rem]">
            {(close) => <FileDetails close={close} />}
          </Popover>
        </Show>
        <AppearanceButton />
        <a
          class="press flex h-8 items-center rounded-full px-3 text-[12.5px] text-ink-2
            hover:bg-raised hover:text-ink"
          href="./bench.html"
        >
          Speed test
        </a>
        <button
          class="press h-8 rounded-full bg-accent px-4 text-[12.5px] font-medium text-on-accent
            hover:bg-accent-hover"
          onClick={() => props.onOpen()}
        >
          Open log file
        </button>
      </div>
    </header>
  );
}

/** The privacy promise, live: requests that could carry data since the page loaded. */
function Privacy() {
  const quiet = () => requestsSinceLoad() === 0;
  return (
    <span
      class="mr-2 hidden items-center gap-2 text-[12.5px] md:flex"
      classList={{ "text-ink-2": quiet(), "text-warn": !quiet() }}
      title={PRIVACY_NOTE}
    >
      <span
        class="size-1.5 rounded-full"
        classList={{ "bg-accent": quiet(), "bg-warn": !quiet() }}
        aria-hidden="true"
      />
      {quiet()
        ? "Nothing has left this tab"
        : `${count(requestsSinceLoad())} requests since the page loaded`}
    </span>
  );
}

/** Cycles the appearance: the system's, light, then dark. */
function AppearanceButton() {
  const next: Record<Appearance, Appearance> = { system: "light", light: "dark", dark: "system" };
  const names: Record<Appearance, string> = {
    system: "Appearance: same as the system",
    light: "Appearance: light",
    dark: "Appearance: dark",
  };
  return (
    <button
      class="press flex size-8 items-center justify-center rounded-full text-ink-2
        hover:bg-raised hover:text-ink"
      aria-label={names[appearance()]}
      title={names[appearance()]}
      onClick={() => setAppearance(next[appearance()])}
    >
      <Show when={appearance() === "system"}>
        <AutoIcon />
      </Show>
      <Show when={appearance() === "light"}>
        <SunIcon />
      </Show>
      <Show when={appearance() === "dark"}>
        <MoonIcon />
      </Show>
    </button>
  );
}

/** What bytesift knows about the open file and what it costs, and the scroll test. */
function FileDetails(props: { close: () => void }) {
  const rows = (): [string, string][] => {
    const file = engine.info();
    if (!file) return [];
    const seconds = Math.max(file.indexMs / 1000, 1e-3);
    const state = engine.fields();
    const engineBytes = state.status === "ready" ? state.ready.wasmBytes : file.wasmBytes;
    const fieldsText =
      state.status === "ready"
        ? `${state.ready.fields.length}, using ${bytes(state.ready.fieldBytes)}`
        : state.status === "reading"
          ? "reading"
          : state.status === "failed"
            ? "couldn't be read"
            : "none";
    return [
      ["Name", file.name],
      ["Size", bytes(file.size)],
      ["Format", FORMAT_NAMES[file.format]],
      ["Rows", count(file.rows)],
      ["Workers", String(file.shards)],
      ["Indexed in", `${count(Math.round(file.indexMs))} ms`],
      ["Indexing speed", `${(file.size / 1048576 / seconds).toFixed(0)} MB/s`],
      ["Index memory", bytes(file.indexBytes)],
      ["Kept fields", fieldsText],
      ["Engine memory", bytes(engineBytes)],
      ["Requests since load", count(requestsSinceLoad())],
    ];
  };
  return (
    <div class="flex flex-col">
      <dl class="rounded-inner px-3 py-2">
        <For each={rows()}>
          {([name, value]) => (
            <div class="flex items-baseline justify-between gap-4 py-1">
              <dt class="shrink-0 text-[12.5px] text-ink-2">{name}</dt>
              <dd class="min-w-0 truncate text-right text-[12.5px] text-ink" title={value}>
                {value}
              </dd>
            </div>
          )}
        </For>
      </dl>
      <Show when={keptFields().length > 0}>
        <div class="mx-3 border-t border-hairline py-2">
          <p class="py-1 text-[12.5px] text-ink-2">Kept in memory</p>
          <For each={keptFields()}>
            {(field) => (
              <div class="flex items-baseline justify-between gap-4 py-0.5">
                <span class="truncate font-mono text-[12px] text-ink">{field.name}</span>
                <span class="shrink-0 text-[12px] text-ink-3">{STORED_KINDS[field.kind]}</span>
              </div>
            )}
          </For>
        </div>
      </Show>
      <div class="mx-3 flex items-center justify-between gap-4 border-t border-hairline py-3">
        <span class="text-[12px] leading-snug text-ink-3">
          Scrolls this file for about 16 seconds and measures how smooth it is.
        </span>
        <button
          class="press h-8 shrink-0 rounded-full border border-hairline px-3.5 text-[12.5px]
            text-ink hover:border-hairline-strong hover:bg-raised disabled:opacity-40"
          disabled={!scrollTestReady()}
          onClick={() => {
            props.close();
            void runScrollTest();
          }}
        >
          Run scroll test
        </button>
      </div>
    </div>
  );
}
