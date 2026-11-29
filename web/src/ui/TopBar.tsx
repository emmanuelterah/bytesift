import { For, Show } from "solid-js";
import { engine } from "../engine";
import { bytes, count, FORMAT_NAMES } from "./format";
import { AutoIcon, Logomark, MoonIcon, SunIcon } from "./icons";
import { requestsSinceLoad } from "./networkAudit";
import { page, PAGES, showPage } from "./pages";
import { type Appearance, appearance, setAppearance } from "./theme";

/** Shown on hover over the privacy line. */
const PRIVACY_NOTE =
  "Counts requests since the page loaded that could carry data off it. " +
  "The security policy blocks them as well.";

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
    <header
      class="relative flex h-14 shrink-0 items-center gap-4 border-b border-hairline px-6"
    >
      <span class="flex items-center gap-2 text-[15px] font-semibold tracking-tight text-ink">
        <Logomark class="size-[22px]" />
        bytesift
      </span>
      <Show when={engine.phase() === "ready" && engine.info()}>
        {(file) => (
          <div class="flex min-w-0 items-baseline gap-3 max-xl:max-w-[10rem]">
            <span class="h-4 w-px self-center bg-hairline" aria-hidden="true" />
            <span class="truncate text-[13px] font-medium text-ink" title={file().name}>
              {file().name}
            </span>
            <span class="hidden truncate text-[12.5px] text-ink-2 2xl:inline">{summary()}</span>
          </div>
        )}
      </Show>
      <Show when={engine.phase() === "ready"}>
        <PageTabs />
      </Show>
      <div class="ml-auto flex shrink-0 items-center gap-2">
        <Privacy />
        <AppearanceButton />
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
      class="absolute left-1/2 flex -translate-x-1/2 rounded-full bg-raised p-0.5 ring-1
        ring-hairline"
      role="tablist"
      aria-label="Pages"
      onKeyDown={onKey}
    >
      <span
        class="pointer-events-none absolute top-0.5 bottom-0.5 left-0.5 w-24 rounded-full
          bg-[var(--tab-on)] shadow-[0_1px_2px_rgb(0_0_0/0.12)] transition-transform
          duration-[var(--dur-panel)] ease-[var(--ease-spring)]"
        style={{ transform: `translateX(${at() * 100}%)` }}
        aria-hidden="true"
      />
      <For each={PAGES}>
        {(p) => (
          <button
            id={`tab-${p.id}`}
            class="relative h-7 w-24 rounded-full text-[12.5px] transition-colors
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
