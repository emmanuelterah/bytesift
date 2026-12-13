import { createSignal, Match, Switch } from "solid-js";
import { engine, openFiles } from "./engine";
import { MAX_FILES, SAMPLE_NAMES } from "./protocol/messages";
import SampleGuide from "./ui/SampleGuide";
import { bytes } from "./ui/format";
import { Logomark } from "./ui/icons";
import FilePage from "./ui/FilePage";
import Histogram from "./ui/Histogram";
import LogGrid from "./ui/LogGrid";
import { page } from "./ui/pages";
import ScrollTestPanel from "./ui/ScrollTest";
import SearchBar from "./ui/SearchBar";
import TopBar from "./ui/TopBar";

/** Big enough to feel real, small enough to make in a second or two. */
const SAMPLE_MEGABYTES = 64;

/** Offered in the picker; other files can still be dropped. */
const ACCEPTED_TYPES = ".jsonl,.ndjson,.json,.log,.txt,.csv,.gz,.logfmt";

/**
 * The whole app: the top bar, then one of four states. Files can be dropped
 * anywhere on the page; several open as one list in time order.
 */
export default function App() {
  const [dragging, setDragging] = createSignal(false);
  const [openingName, setOpeningName] = createSignal("");
  let picker!: HTMLInputElement;
  let adder!: HTMLInputElement;

  /** Opens `files` in place of what's open, or with `add`, alongside it. */
  const open = (list: FileList | null | undefined, add = false) => {
    const files = Array.from(list ?? []).slice(0, MAX_FILES);
    if (files.length === 0) return;
    const count = files.length + (add ? (engine.info()?.files.length ?? 0) : 0);
    setOpeningName(count === 1 ? files[0]!.name : `${count} files`);
    void openFiles(files, add);
  };
  const choose = () => picker.click();
  const chooseMore = () => adder.click();
  /** Makes the sample outage here and opens it. */
  const openSample = () => {
    setOpeningName(SAMPLE_NAMES.jsonl);
    void openFiles([], false, { format: "jsonl", megabytes: SAMPLE_MEGABYTES });
  };

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    open(event.dataTransfer?.files);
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
      <TopBar onOpen={choose} onAdd={chooseMore} />
      <DropTarget shown={dragging()} />
      <input
        ref={picker}
        type="file"
        class="hidden"
        accept={ACCEPTED_TYPES}
        multiple
        onChange={(event) => {
          open(event.currentTarget.files);
          event.currentTarget.value = "";
        }}
      />
      <input
        ref={adder}
        type="file"
        class="hidden"
        accept={ACCEPTED_TYPES}
        multiple
        onChange={(event) => {
          open(event.currentTarget.files, true);
          event.currentTarget.value = "";
        }}
      />
      <main class="flex min-h-0 flex-1 flex-col px-6 pt-4 pb-6">
        <Switch>
          <Match when={engine.phase() === "ready"}>
            <Workspace />
          </Match>
          <Match
            when={
              engine.phase() === "sample" ||
              engine.phase() === "decompress" ||
              engine.phase() === "index" ||
              engine.phase() === "place"
            }
          >
            <Opening name={openingName()} />
          </Match>
          <Match when={engine.phase() === "error"}>
            <Failed message={engine.error() ?? ""} onOpen={choose} />
          </Match>
          <Match when={engine.phase() === "idle"}>
            <Welcome onOpen={choose} onSample={openSample} />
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
      <SampleGuide />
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

/**
 * The empty screen: what bytesift is and the one thing to do, with a sample
 * for someone without a log to hand.
 */
function Welcome(props: { onOpen: () => void; onSample: () => void }) {
  return (
    <div class="flex flex-1 items-center justify-center overflow-y-auto">
      <div class="arrive flex w-full max-w-3xl flex-col items-center px-6 py-10 text-center">
        <Logomark class="size-12" />
        <h1 class="mt-7 text-display leading-tight font-semibold tracking-tight text-ink">
          Read a log without sending it anywhere
        </h1>
        <p class="mt-3 max-w-lg text-title leading-relaxed text-ink-2">
          Open a JSON lines, logfmt or CSV file and search every record in this tab. Nothing
          is uploaded.
        </p>
        <div class="mt-8 flex items-center gap-4">
          <button
            class="press h-10 rounded-full bg-accent px-6 text-title font-medium
              text-on-accent hover:bg-accent-hover"
            onClick={() => props.onOpen()}
          >
            Open log file
          </button>
          <span class="text-body text-ink-3">or drop one or more anywhere</span>
        </div>
        <p class="mt-10 text-body text-ink-3">
          No log to hand?{" "}
          <button
            class="rounded-sm font-medium text-accent underline-offset-2 hover:underline"
            onClick={() => props.onSample()}
          >
            Open a sample outage
          </button>
          , written here in your browser, and find its cause in three searches.
        </p>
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
      <span class="text-figure font-semibold tracking-tight text-ink">Drop to open</span>
      <span class="text-body text-ink-2">It's read here, and stays on this computer.</span>
    </div>
  );
}

/**
 * Progress while files are unpacked and indexed, and with several, while
 * their times are read to place their lines in order.
 */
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
    if (unpacking) return `Unpacking into this browser's storage: ${done}${speed}`;
    if (engine.phase() === "sample") return `Writing the sample outage: ${done}${of}`;
    if (engine.phase() === "place") return `Reading times to put the lines in order: ${done}${of}`;
    return `Indexing ${done}${of}${speed}`;
  };
  return (
    <div
      class="flex flex-1 items-center justify-center rounded-panel border border-hairline
        bg-layer"
    >
      <div class="arrive w-full max-w-md px-6" role="status">
        <p class="truncate text-title font-medium text-ink">{props.name}</p>
        <p class="mt-1 text-body text-ink-2">{words()}</p>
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
        <h2 class="text-figure font-semibold tracking-tight text-ink">
          This file couldn't be opened
        </h2>
        <p class="mt-2 text-body leading-relaxed text-error">{props.message}</p>
        <button
          class="press mt-6 h-9 rounded-full bg-accent px-5 text-body font-medium
            text-on-accent hover:bg-accent-hover"
          onClick={() => props.onOpen()}
        >
          Open another file
        </button>
      </div>
    </div>
  );
}
