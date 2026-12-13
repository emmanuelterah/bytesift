/**
 * The page's only connection to the engine: the coordinator worker wrapped in
 * promises, plus Solid signals for the screen. Components never talk to a
 * worker directly.
 */
import { createSignal } from "solid-js";
import type {
  Candidate,
  SampleRequest,
  FieldCounts,
  FieldsReady,
  HistogramView,
  OpenedInfo,
  RowView,
  SearchResult,
  StoredItem,
  UiEvent,
  UiRequest,
} from "./protocol/messages";

/** What the app is doing. */
export type Phase = "idle" | "sample" | "decompress" | "index" | "place" | "ready" | "error";

/**
 * Where the open file's kept fields are; they fill in after it opens, and again
 * each time a new set is chosen. `run` numbers each set; `kept` lists them as
 * indexes into the file's candidates, in the order rows carry their values.
 */
export type FieldsState =
  | { status: "none" }
  | { status: "reading"; run: number; kept: number[]; bytesDone: number; bytesTotal: number }
  | { status: "ready"; run: number; kept: number[]; ready: FieldsReady }
  | { status: "failed"; run: number; kept: number[]; message: string };

/**
 * The search typed last. `mistake` places the mistake in `text` as UTF-16
 * offsets, for underlining.
 */
export type SearchState =
  | { status: "none" }
  | { status: "mistake"; text: string; message: string; start: number; end: number }
  | { status: "running"; run: number; standard: string; bytesDone: number; bytesTotal: number }
  | { status: "done"; run: number; standard: string; result: SearchResult }
  | { status: "failed"; run: number; standard: string; message: string };

/**
 * The field counted last: among every row, or with `search`, a finished
 * search's matches.
 */
export type CountState =
  | { status: "none" }
  | {
      status: "running";
      run: number;
      field: string;
      search?: number;
      bytesDone: number;
      bytesTotal: number;
    }
  | { status: "done"; run: number; field: string; search?: number; counts: FieldCounts }
  | { status: "failed"; run: number; field: string; search?: number; message: string };

/** The finished search whose matches are on screen. */
export interface ShownSearch {
  run: number;
  standard: string;
  matches: number;
}

/** A request awaiting the coordinator's reply. */
interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/** A newer request made this one pointless. */
export class SupersededError extends Error {}

const worker = new Worker(new URL("./workers/coordinator.ts", import.meta.url), {
  type: "module",
});

let nextId = 1;
/** Id of the most recent `open`; replies to older opens are ignored. */
let latestOpenId = 0;
/** The newest field run of the open file; messages from older runs are ignored. */
let fieldsRun = 0;
/** Id of the newest `search` request; replies to older ones are ignored. */
let latestSearchId = 0;
/** The run of the newest search; messages about other runs are ignored. */
let searchRun = 0;
/** Id of the newest `count` request; replies to older ones are ignored. */
let latestCountId = 0;
/** The run of the newest count; messages about other runs are ignored. */
let countRun = 0;
const pending = new Map<number, Pending>();

const [phase, setPhase] = createSignal<Phase>("idle");
const [progress, setProgress] = createSignal({ bytesDone: 0, bytesTotal: 0, mbPerSec: 0 });
const [info, setInfo] = createSignal<OpenedInfo | null>(null);
const [error, setError] = createSignal<string | null>(null);
const [fields, setFields] = createSignal<FieldsState>({ status: "none" });
/** Bumped each time a file finishes opening, so caches know to reset. */
const [generation, setGeneration] = createSignal(0);
const [search, setSearch] = createSignal<SearchState>({ status: "none" });
/** Stays on screen while a newer search runs, so the view doesn't flicker. */
const [shown, setShown] = createSignal<ShownSearch | null>(null);
const [counting, setCounting] = createSignal<CountState>({ status: "none" });

/**
 * Whether field messages for `openId` and `run` are about what's on screen.
 * The first run of a file is learned from its first message.
 */
function isCurrentRun(openId: number, run: number): boolean {
  if (openId !== latestOpenId || run < fieldsRun) return false;
  fieldsRun = run;
  return true;
}

/**
 * Whether the page knows which fields run `run` stores: it's the run shown
 * (`shown`), or the first run of a file (`shown` 0, from `opened`). A new run
 * is known once `chooseFields` gets its reply.
 */
function knowsRun(shown: number, run: number): boolean {
  return shown === 0 || shown === run;
}

/** Rejects with `failure` if given, else resolves with `value`. */
function settle(id: number, value: unknown, failure?: Error): void {
  const waiting = pending.get(id);
  if (!waiting) return;
  pending.delete(id);
  if (failure) waiting.reject(failure);
  else waiting.resolve(value);
}

worker.onmessage = (event: MessageEvent<UiEvent>) => {
  const message = event.data;
  switch (message.type) {
    case "progress":
      setPhase(message.phase);
      setProgress({
        bytesDone: message.bytesDone,
        bytesTotal: message.bytesTotal,
        mbPerSec: message.mbPerSec,
      });
      break;
    case "opened":
      settle(message.id, message.info);
      break;
    case "fieldsProgress": {
      const now = fields();
      if (now.status === "none" || !knowsRun(now.run, message.run)) break;
      if (!isCurrentRun(message.openId, message.run)) break;
      setFields({
        status: "reading",
        run: message.run,
        kept: now.kept,
        bytesDone: message.bytesDone,
        bytesTotal: message.bytesTotal,
      });
      break;
    }
    case "fieldsReady":
      if (!isCurrentRun(message.openId, message.run)) break;
      setFields({
        status: "ready",
        run: message.run,
        kept: message.ready.kept,
        ready: message.ready,
      });
      break;
    case "fieldsFailed": {
      const now = fields();
      if (now.status === "none" || !knowsRun(now.run, message.run)) break;
      if (!isCurrentRun(message.openId, message.run)) break;
      setFields({ status: "failed", run: message.run, kept: now.kept, message: message.message });
      break;
    }
    case "fieldsStarted":
      settle(message.id, message);
      break;
    case "rows":
      settle(message.id, message.rows);
      break;
    case "searchTimed":
      settle(message.id, { ms: message.ms, result: message.result });
      break;
    case "remembered":
      settle(message.id, message.info);
      break;
    case "stored":
      settle(message.id, { items: message.items, usage: message.usage, quota: message.quota });
      break;
    case "histogram":
      settle(message.id, { histogram: message.histogram, unavailable: message.unavailable });
      break;
    case "searchStarted":
      settle(message.id, null);
      if (message.id !== latestSearchId) break;
      searchRun = message.run;
      setSearch({
        status: "running",
        run: message.run,
        standard: message.standard,
        bytesDone: 0,
        bytesTotal: 0,
      });
      break;
    case "searchCleared":
      settle(message.id, null);
      if (message.id !== latestSearchId) break;
      searchRun = 0;
      setSearch({ status: "none" });
      setShown(null);
      break;
    case "searchMistake":
      settle(message.id, null);
      if (message.id !== latestSearchId) break;
      setSearch({ status: "mistake", text: pendingText, ...message });
      break;
    case "searchProgress": {
      const now = search();
      if (message.run !== searchRun || now.status !== "running") break;
      setSearch({ ...now, bytesDone: message.bytesDone, bytesTotal: message.bytesTotal });
      break;
    }
    case "searchDone": {
      const now = search();
      if (message.run !== searchRun || now.status !== "running") break;
      const { run, result } = message;
      setSearch({ status: "done", run, standard: now.standard, result });
      setShown({ run, standard: now.standard, matches: result.matches });
      break;
    }
    case "searchFailed": {
      const now = search();
      if (message.run !== searchRun || now.status !== "running") break;
      const { run, message: failure } = message;
      setSearch({ status: "failed", run, standard: now.standard, message: failure });
      break;
    }
    case "countStarted":
      settle(message.id, null);
      if (message.id !== latestCountId) break;
      countRun = message.run;
      break;
    case "countProgress": {
      const now = counting();
      if (message.run !== countRun || now.status !== "running") break;
      const { run, bytesDone, bytesTotal } = message;
      setCounting({ ...now, run, bytesDone, bytesTotal });
      break;
    }
    case "countDone": {
      const now = counting();
      if (message.run !== countRun || now.status !== "running") break;
      setCounting({
        status: "done",
        run: message.run,
        field: now.field,
        search: now.search,
        counts: message.counts,
      });
      break;
    }
    case "countFailed": {
      const now = counting();
      if (message.run !== countRun || now.status !== "running") break;
      const { run, message: failure } = message;
      const { field, search } = now;
      setCounting({ status: "failed", run, field, search, message: failure });
      break;
    }
    case "error": {
      const failure = message.superseded
        ? new SupersededError(message.message)
        : new Error(message.message);
      settle(message.id, undefined, failure);
      break;
    }
  }
};

/** A crashed coordinator fails every waiting request, so nothing waits forever. */
worker.onerror = (event) => {
  event.preventDefault();
  const failure = new Error(`The engine stopped unexpectedly: ${event.message}`);
  for (const id of [...pending.keys()]) settle(id, undefined, failure);
  setError(failure.message);
  setPhase("error");
};

/** `Omit` applied to each member of a union. */
type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never;
/** `id` is added when sent. */
type Request = WithoutId<UiRequest>;

/** Settled by the coordinator's reply to `id`. */
function send<T>(request: Request, id = nextId++): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
    worker.postMessage({ ...request, id } as UiRequest);
  });
}

/**
 * Opens `files`, replacing whatever is open, or with `add`, adding them to
 * the files open. Several files show as one list in time order. With
 * `sample`, the sample outage is made in this browser and opened instead.
 * Progress, the result and any failure arrive in the engine's signals.
 */
export async function openFiles(
  files: File[],
  add = false,
  sample?: SampleRequest,
): Promise<void> {
  const id = nextId++;
  latestOpenId = id;
  setError(null);
  setInfo(null);
  setFields({ status: "none" });
  fieldsRun = 0;
  latestSearchId = 0;
  searchRun = 0;
  setSearch({ status: "none" });
  setShown(null);
  forgetCount();
  setPhase("index");
  const size = files.reduce((sum, f) => sum + f.size, 0);
  setProgress({ bytesDone: 0, bytesTotal: size, mbPerSec: 0 });
  // Keep unpacked copies when space runs low. Only the page can ask; a refusal
  // changes nothing.
  navigator.storage?.persist?.().catch(() => undefined);
  try {
    const opened = await send<OpenedInfo>({ type: "open", files, add, sample }, id);
    if (id !== latestOpenId) return;
    setInfo(opened);
    // Progress messages may already have arrived; only start the count if not.
    if (opened.kept.length > 0 && fields().status === "none") {
      setFields({
        status: "reading",
        run: 0,
        kept: opened.kept,
        bytesDone: 0,
        bytesTotal: opened.size,
      });
    }
    setGeneration((g) => g + 1);
    setPhase("ready");
  } catch (err) {
    if (id !== latestOpenId || err instanceof SupersededError) return;
    setError(err instanceof Error ? err.message : String(err));
    setPhase("error");
  }
}

/** Runs `text` once, fresh, on every open file and says how long it took. */
export function timeSearch(text: string): Promise<{ ms: number; result: SearchResult }> {
  return send({ type: "timeSearch", text });
}

/**
 * Saves, or with `remember` false deletes, the index and kept fields of
 * every open file in this browser, and updates what's open to say so.
 */
export async function remember(remember: boolean): Promise<void> {
  const generation = info();
  const updated = await send<OpenedInfo>({ type: remember ? "remember" : "forget" });
  // Only if the same files are still open.
  if (info() === generation) setInfo({ ...updated });
}

/** What's in the browser's private storage, largest first. */
export interface Stored {
  items: StoredItem[];
  /** Bytes used and allowed, if the browser says. */
  usage?: number;
  quota?: number;
}

/** Lists what's stored, after deleting the items `keys`, if any. */
export async function storedItems(keys: string[] = []): Promise<Stored> {
  const now = info();
  const stored = await send<Stored>(
    keys.length > 0 ? { type: "deleteStored", keys } : { type: "stored" },
  );
  // A deleted saved index of an open file means it's no longer remembered.
  const deleted = new Set(keys);
  if (now && info() === now && now.files.some((f) => f.remembered)) {
    const kept = new Set(stored.items.filter((i) => i.kind === "index").map((i) => i.name));
    if (deleted.size > 0) {
      setInfo({
        ...now,
        files: now.files.map((f) => ({ ...f, remembered: f.remembered && kept.has(f.name) })),
      });
    }
  }
  return stored;
}

/**
 * Up to 200 records from position `from`, of the whole file or, with
 * `search`, of that finished search's matches; fewer near the end, none if no
 * file is open.
 */
export function fetchRows(from: number, count: number, search?: number): Promise<RowView[]> {
  return send<RowView[]>({ type: "rows", from, count, search });
}

/** A histogram, or why there isn't one. */
export interface HistogramReply {
  histogram: HistogramView | null;
  unavailable?: string;
}

/**
 * Rows over time in at most `buckets` buckets: every row, or with `search`,
 * a finished search's matches.
 */
export function fetchHistogram(buckets: number, search?: number): Promise<HistogramReply> {
  return send<HistogramReply>({ type: "histogram", buckets, search });
}

/** The text of the newest search, for placing its mistake. */
let pendingText = "";

/**
 * Runs `text` on the open file, replacing any running search; blank text
 * clears it. Progress, the result or the mistake arrive in `engine.search`.
 */
export function runSearch(text: string): void {
  const id = nextId++;
  latestSearchId = id;
  pendingText = text;
  // Until the reply names the new run, no run's messages apply.
  searchRun = -1;
  // A count was of the matches being replaced; the coordinator stops it too.
  forgetCount();
  setSearch({ status: "running", run: -1, standard: text, bytesDone: 0, bytesTotal: 0 });
  send({ type: "search", text }, id).catch((err: unknown) => {
    if (id !== latestSearchId) return;
    const message = err instanceof Error ? err.message : String(err);
    setSearch({ status: "failed", run: 0, standard: text, message });
  });
}

/**
 * Counts the values of `field`, named as in a search, among every row or,
 * with `search`, a finished search's matches, replacing any running count.
 * Progress and the result arrive in `engine.counting`.
 */
export function countField(field: string, search?: number): void {
  const id = nextId++;
  latestCountId = id;
  // Until the reply names the new run, no run's messages apply.
  countRun = -1;
  setCounting({ status: "running", run: -1, field, search, bytesDone: 0, bytesTotal: 0 });
  send({ type: "count", field, search }, id).catch((err: unknown) => {
    if (id !== latestCountId) return;
    const message = err instanceof Error ? err.message : String(err);
    setCounting({ status: "failed", run: 0, field, search, message });
  });
}

/** Ignores any count still running, and clears the last one. */
export function forgetCount(): void {
  latestCountId = 0;
  countRun = 0;
  setCounting({ status: "none" });
}

/**
 * Keeps the fields at `kept`, indexes into the open file's candidates, instead
 * of the current ones. Resolves once the shards have started; the fields then
 * fill in as after opening. Rejects if a field can't be kept.
 */
export async function chooseFields(kept: number[]): Promise<void> {
  const openId = latestOpenId;
  const total = info()?.size ?? 0;
  const started = await send<{ run: number; kept: number[] }>({ type: "setFields", kept });
  if (openId !== latestOpenId || started.run < fieldsRun) return;
  fieldsRun = started.run;
  setFields({
    status: "reading",
    run: started.run,
    kept: started.kept,
    bytesDone: 0,
    bytesTotal: total,
  });
}

/** The kept fields, in the order rows carry their values. */
export function keptFields(): Candidate[] {
  const state = fields();
  const candidates = info()?.candidates ?? [];
  if (state.status === "none") return [];
  return state.kept.map((i) => candidates[i]).filter((c): c is Candidate => c !== undefined);
}

/** Read-only state for the screen. */
export const engine = {
  phase,
  progress,
  info,
  error,
  generation,
  fields,
  search,
  shown,
  counting,
};
