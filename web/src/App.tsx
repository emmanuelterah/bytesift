import { createSignal, For, Match, Switch } from "solid-js";
import { engine, openFile } from "./engine";
import { bytes } from "./ui/format";
import { Logomark } from "./ui/icons";
import FilePage from "./ui/FilePage";
import Histogram from "./ui/Histogram";
import LogGrid from "./ui/LogGrid";
import { page } from "./ui/pages";
import ScrollTestPanel from "./ui/ScrollTest";
import SearchBar from "./ui/SearchBar";
import TopBar from "./ui/TopBar";

/** Offered in the picker; other files can still be dropped. */
const ACCEPTED_TYPES = ".jsonl,.ndjson,.json,.log,.txt,.csv,.gz,.logfmt";

/**
 * The whole app: the top bar, then one of four states. A file can be dropped
 * anywhere on the page.
 */
export default function App() {
  const [dragging, setDragging] = createSignal(false);
  const [openingName, setOpeningName] = createSignal("");
  let picker!: HTMLInputElement;

  const open = (file: File) => {
    setOpeningName(file.name);
    void openFile(file);
  };
  const choose = () => picker.click();

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer?.files?.[0];
    if (file) open(file);
  };

  return (
    <div
      class="flex h-full flex-col"
      onDragOver={(event) => {
        event.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(event) => {
        // Leaving a child element isn't leaving the page.
        if (event.relatedTarget === null) setDragging(false);
      }}
      onDrop={onDrop}
    >
      <TopBar onOpen={choose} />
      <DropTarget shown={dragging()} />
      <input
        ref={picker}
        type="file"
        class="hidden"
        accept={ACCEPTED_TYPES}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          if (file) open(file);
          event.currentTarget.value = "";
        }}
      />
      <main class="flex min-h-0 flex-1 flex-col px-6 pt-4 pb-6">
        <Switch>
          <Match when={engine.phase() === "ready"}>
            <Workspace />
          </Match>
          <Match when={engine.phase() === "decompress" || engine.phase() === "index"}>
            <Opening name={openingName()} />
          </Match>
          <Match when={engine.phase() === "error"}>
            <Failed message={engine.error() ?? ""} onOpen={choose} />
          </Match>
          <Match when={engine.phase() === "idle"}>
            <Welcome onOpen={choose} />
          </Match>
        </Switch>
      </main>
    </div>
  );
}

/**
 * An open file's three pages. Each stays mounted while hidden, so switching
 * keeps its place: the scroll position, the selection, the open record. The
 * search field serves Lines and Timeline alike, since one search drives both.
 */
function Workspace() {
  return (
    <div class="flex min-h-0 flex-1 flex-col gap-4">
      <div classList={{ hidden: page() === "file" }}>
        <SearchBar />
      </div>
      <div
        class="flex min-h-0 flex-1 flex-col"
        classList={{ hidden: page() !== "lines" }}
        role="tabpanel"
        aria-labelledby="tab-lines"
      >
        <LogGrid />
      </div>
      <div
        class="flex min-h-0 flex-1 flex-col"
        classList={{ hidden: page() !== "timeline" }}
        role="tabpanel"
        aria-labelledby="tab-timeline"
      >
        <Histogram />
      </div>
      <div
        class="flex min-h-0 flex-1 flex-col"
        classList={{ hidden: page() !== "file" }}
        role="tabpanel"
        aria-labelledby="tab-file"
      >
        <FilePage />
      </div>
      <ScrollTestPanel />
    </div>
  );
}

/** What the welcome screen promises, each one something the app makes true. */
const FACTS = [
  {
    title: "Stays on this computer",
    body:
      "The file is read in place. The page's security policy blocks any request " +
      "that could carry it off.",
  },
  {
    title: "Answers from memory",
    body: "An index is built while the file opens, so most searches come back in milliseconds.",
  },
  {
    title: "Nothing to set up",
    body: "The format and the fields are found from the file itself, gzipped or not.",
  },
];

/** The empty screen: what bytesift is, the one thing to do, and why it's safe. */
function Welcome(props: { onOpen: () => void }) {
  return (
    <div class="flex flex-1 items-center justify-center overflow-y-auto">
      <div class="arrive flex w-full max-w-3xl flex-col items-center px-6 py-10 text-center">
        <Logomark class="size-12" />
        <h1 class="mt-7 text-[34px] leading-tight font-semibold tracking-tight text-ink">
          Read a log without sending it anywhere
        </h1>
        <p class="mt-3 max-w-lg text-[15px] leading-relaxed text-ink-2">
          Open a JSON lines, logfmt or CSV file and search every record in this tab. Nothing
          is uploaded.
        </p>
        <div class="mt-8 flex items-center gap-4">
          <button
            class="press h-10 rounded-full bg-accent px-6 text-[14px] font-medium
              text-on-accent hover:bg-accent-hover"
            onClick={() => props.onOpen()}
          >
            Open log file
          </button>
          <span class="text-[13px] text-ink-3">or drop it anywhere</span>
        </div>
        <dl
          class="mt-16 grid w-full grid-cols-3 gap-px overflow-hidden rounded-panel
            border border-hairline bg-hairline text-left max-md:grid-cols-1"
        >
          <For each={FACTS}>
            {(fact) => (
              <div class="bg-ground px-5 py-4">
                <dt class="text-[13px] font-medium text-ink">{fact.title}</dt>
                <dd class="mt-1 text-[12.5px] leading-relaxed text-ink-2">{fact.body}</dd>
              </div>
            )}
          </For>
        </dl>
      </div>
    </div>
  );
}

/**
 * Covers the page while a file is held over it, so it's clear where it can
 * land. Hidden, it's also invisible, so its blur costs nothing.
 */
function DropTarget(props: { shown: boolean }) {
  return (
    <div
      class="glass pointer-events-none fixed inset-3 z-50 flex flex-col items-center
        justify-center gap-4 rounded-panel border-2 border-dashed border-accent
        transition-[opacity,visibility] duration-[var(--dur-small)]"
      classList={{ "invisible opacity-0": !props.shown }}
      aria-hidden="true"
    >
      <Logomark class="size-12" />
      <span class="text-xl font-semibold tracking-tight text-ink">Drop to open</span>
      <span class="text-[13px] text-ink-2">It's read here, and stays on this computer.</span>
    </div>
  );
}

/** Progress while a file is unpacked and indexed. */
function Opening(props: { name: string }) {
  const share = () => {
    const p = engine.progress();
    return p.bytesTotal ? Math.min(1, p.bytesDone / p.bytesTotal) : 0;
  };
  const words = () => {
    const p = engine.progress();
    const unpacking = engine.phase() === "decompress";
    const done = bytes(p.bytesDone);
    const of = p.bytesTotal ? ` of ${bytes(p.bytesTotal)}` : "";
    const speed = p.mbPerSec > 0 ? ` at ${p.mbPerSec.toFixed(0)} MB/s` : "";
    return unpacking
      ? `Unpacking into this browser's storage: ${done}${speed}`
      : `Indexing ${done}${of}${speed}`;
  };
  return (
    <div
      class="flex flex-1 items-center justify-center rounded-panel border border-hairline
        bg-layer"
    >
      <div class="arrive w-full max-w-md px-6" role="status">
        <p class="truncate text-[15px] font-medium text-ink">{props.name}</p>
        <p class="mt-1 text-[12.5px] text-ink-2">{words()}</p>
        <div class="mt-4 h-1.5 overflow-hidden rounded-full bg-hairline">
          <div
            class="h-full w-full origin-left rounded-full bg-accent transition-transform
              duration-[var(--dur-small)] ease-out"
            style={{ transform: `scaleX(${share()})` }}
          />
        </div>
      </div>
    </div>
  );
}

/** Why a file couldn't be opened, and the way out. */
function Failed(props: { message: string; onOpen: () => void }) {
  return (
    <div
      class="flex flex-1 items-center justify-center rounded-panel border border-hairline
        bg-layer"
    >
      <div class="arrive flex max-w-md flex-col items-center px-6 text-center" role="alert">
        <h2 class="text-xl font-semibold tracking-tight text-ink">This file couldn't be opened</h2>
        <p class="mt-2 text-[13px] leading-relaxed text-error">{props.message}</p>
        <button
          class="press mt-6 h-9 rounded-full bg-accent px-5 text-[13px] font-medium
            text-on-accent hover:bg-accent-hover"
          onClick={() => props.onOpen()}
        >
          Open another file
        </button>
      </div>
    </div>
  );
}
