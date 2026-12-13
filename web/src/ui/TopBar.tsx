import { For, Show } from "solid-js";
import { engine } from "../engine";
import type { Format } from "../protocol/messages";
import { bytes, count, FORMAT_NAMES } from "./format";
import { Logomark, MoonIcon, SunIcon } from "./icons";
import { requestsSinceLoad } from "./networkAudit";
import { page, PAGES, showPage } from "./pages";
import { appearance, followsSystem, setAppearance } from "./theme";

/** Shown on hover over the request warning. */
const PRIVACY_NOTE =
  "Counts requests since the page loaded that could carry data off it. " +
  "The security policy blocks them as well.";

/** The format as it's usually written, short enough for a badge. */
const FORMAT_BADGES: Record<Format, string> = {
  jsonl: "JSONL",
  logfmt: "logfmt",
  csv: "CSV",
  text: "Text",
};

/**
 * The bar across the top: a capsule of glass resting just inside the window,
 * with the same edges as the search field and the page below it, holding the
 * name, the open file, the pages, a warning if any request has left, the
 * appearance, and the main action. Its controls are capsules 8 px inside it,
 * so their corners follow its own.
 */
export default function TopBar(props: { onOpen: () => void; onAdd: () => void }) {
  return (
    <div class="shrink-0 px-6 pt-3">
      <header class="glass-bar relative flex h-12 items-center gap-3 rounded-full px-2">
        <span
          class="flex shrink-0 items-center gap-2 pl-1 text-title font-semibold tracking-tight
            text-ink"
        >
          <Logomark class="size-[22px]" />
          bytesift
        </span>
        <Show when={engine.phase() === "ready" && engine.info()}>
          {(file) => <FileChip name={file().name} format={file().format} />}
        </Show>
        <Show when={engine.phase() === "ready"}>
          <PageTabs />
        </Show>
        <div class="ml-auto flex shrink-0 items-center gap-1.5">
          <Privacy />
          <AppearanceButton />
          {/* A quiet capsule: the welcome screen holds the main action, and with a
              file open the main action is searching it. */}
          <Show when={engine.phase() === "ready"}>
            <button
              class="press h-8 rounded-full px-4 text-body font-medium text-ink ring-1
                ring-hairline hover:bg-raised hover:ring-hairline-strong"
              title="Add files to the ones open, shown together in time order"
              onClick={() => props.onAdd()}
            >
              Add file
            </button>
          </Show>
          <button
            class="press h-8 rounded-full px-4 text-body font-medium text-ink ring-1
              ring-hairline hover:bg-raised hover:ring-hairline-strong"
            onClick={() => props.onOpen()}
          >
            Open log file
          </button>
        </div>
      </header>
    </div>
  );
}

/**
 * The open file, as one capsule: its format, its name and its size in lines.
 * It opens the File page, where everything else about the file is.
 */
function FileChip(props: { name: string; format: Format }) {
  const several = () => (engine.info()?.files.length ?? 1) > 1;
  const summary = () => {
    const file = engine.info();
    if (!file) return props.name;
    if (several()) {
      const files = `${file.files.length} files in time order`;
      return `${files}: ${count(file.rows)} rows, ${bytes(file.size)}`;
    }
    const unpacked = file.compressedSize ? `, unpacked from ${bytes(file.compressedSize)}` : "";
    const format = FORMAT_NAMES[file.format];
    return `${props.name}: ${count(file.rows)} rows, ${bytes(file.size)} of ${format}${unpacked}`;
  };
  return (
    <button
      class="press flex h-8 min-w-0 items-center gap-2 rounded-full pr-3 pl-1 text-left
        hover:bg-[var(--hover-tint)] max-xl:max-w-[12rem]"
      title={summary()}
      aria-label={`${summary()}. Show the file's details`}
      onClick={() => showPage("file")}
    >
      <span
        class="shrink-0 rounded-full bg-[var(--hover-tint)] px-2 py-0.5 text-caption font-medium
          text-ink-2 ring-1 ring-hairline"
      >
        {several() ? `${engine.info()?.files.length ?? 0} files` : FORMAT_BADGES[props.format]}
      </span>
      <span class="truncate text-body font-medium text-ink">
        {several() ? `${engine.info()?.files[0]?.name ?? ""} and others` : props.name}
      </span>
      <span class="hidden shrink-0 text-body text-ink-3 tabular-nums xl:inline">
        {count(engine.info()?.rows ?? 0)} lines
      </span>
    </button>
  );
}

/**
 * Appears only if a request that could carry data has left the page since it
 * loaded. While nothing has, the bar stays quiet.
 */
function Privacy() {
  const sent = () => requestsSinceLoad();
  return (
    <Show when={sent() > 0}>
      <span
        class="mr-1.5 hidden h-8 items-center gap-2 rounded-full px-3 text-body text-warn
          ring-1 ring-hairline md:flex"
        title={PRIVACY_NOTE}
      >
        <span class="size-1.5 rounded-full bg-warn" aria-hidden="true" />
        {count(sent())} {sent() === 1 ? "request" : "requests"} since the page loaded
      </span>
    </Show>
  );
}

/**
 * Switches between light and dark, showing the one in use. The app follows the
 * system until switched; switching back to the system's appearance follows it again.
 */
function AppearanceButton() {
  const name = () => {
    const now = appearance() === "light" ? "Light" : "Dark";
    const source = followsSystem() ? ", as the system is" : "";
    const other = appearance() === "light" ? "dark" : "light";
    return `${now} appearance${source}. Switch to ${other}`;
  };
  return (
    <button
      class="press flex size-8 items-center justify-center rounded-full text-ink-2
        hover:bg-raised hover:text-ink"
      aria-label={name()}
      title={name()}
      onClick={() => setAppearance(appearance() === "light" ? "dark" : "light")}
    >
      <Show when={appearance() === "light"} fallback={<MoonIcon />}>
        <SunIcon />
      </Show>
    </button>
  );
}

/**
 * Switches between the open file's pages: a segmented control whose highlight
 * slides to the chosen page. The arrow keys move between pages, as in a tab list.
 */
function PageTabs() {
  const at = () => PAGES.findIndex((p) => p.id === page());
  const onKey = (event: KeyboardEvent) => {
    const step: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1 };
    const move = step[event.key];
    if (move === undefined) return;
    event.preventDefault();
    const next = PAGES[(at() + move + PAGES.length) % PAGES.length]!;
    showPage(next.id);
    (event.currentTarget as HTMLElement).querySelector<HTMLElement>(`#tab-${next.id}`)?.focus();
  };
  return (
    // Centred in the bar, whatever is either side of it.
    <div
      class="absolute left-1/2 flex -translate-x-1/2 rounded-full bg-[var(--hover-tint)] p-0.5"
      role="tablist"
      aria-label="Pages"
      onKeyDown={onKey}
    >
      <span
        class="pointer-events-none absolute top-0.5 bottom-0.5 left-0.5 w-24 rounded-full
          bg-[var(--tab-on)] shadow-[0_1px_3px_rgb(0_0_0/0.14),0_0_0_0.5px_rgb(0_0_0/0.06)]
          transition-transform
          duration-[var(--dur-panel)] ease-[var(--ease-spring)]"
        style={{ transform: `translateX(${at() * 100}%)` }}
        aria-hidden="true"
      />
      <For each={PAGES}>
        {(p) => (
          <button
            id={`tab-${p.id}`}
            class="relative h-7 w-24 rounded-full text-body transition-colors
              duration-[var(--dur-small)]"
            classList={{
              "font-medium text-ink": page() === p.id,
              "text-ink-2 hover:text-ink": page() !== p.id,
            }}
            role="tab"
            aria-selected={page() === p.id}
            tabindex={page() === p.id ? 0 : -1}
            onClick={() => showPage(p.id)}
          >
            {p.name}
          </button>
        )}
      </For>
    </div>
  );
}
