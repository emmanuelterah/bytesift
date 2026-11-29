/**
 * The page's only connection to the engine: the coordinator worker wrapped in
 * promises, plus Solid signals for the screen. Components never talk to a
 * worker directly.
 */
import { createSignal } from "solid-js";
import type {
  Candidate,
  FieldsReady,
  OpenedInfo,
  RowView,
  UiEvent,
  UiRequest,
} from "./protocol/messages";

/** What the app is doing. */
export type Phase = "idle" | "decompress" | "index" | "ready" | "error";

/** Where the open file's kept fields are; they fill in after it opens. */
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
const pending = new Map<number, Pending>();

const [phase, setPhase] = createSignal<Phase>("idle");
const [progress, setProgress] = createSignal({ bytesDone: 0, bytesTotal: 0, mbPerSec: 0 });
const [info, setInfo] = createSignal<OpenedInfo | null>(null);
const [error, setError] = createSignal<string | null>(null);
const [fields, setFields] = createSignal<FieldsState>({ status: "none" });
/** Bumped each time a file finishes opening, so caches know to reset. */
const [generation, setGeneration] = createSignal(0);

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
 * Opens `file`, replacing any open one, and updates the signals as it goes. If
 * another file is opened first, this one's result is discarded.
 */
export async function openFile(file: File): Promise<void> {
  const id = nextId++;
  latestOpenId = id;
  setError(null);
  setInfo(null);
  setFields({ status: "none" });
  fieldsRun = 0;
  setPhase("index");
  setProgress({ bytesDone: 0, bytesTotal: file.size, mbPerSec: 0 });
  // Keep unpacked copies when space runs low. Only the page can ask; a refusal
  // changes nothing.
  navigator.storage?.persist?.().catch(() => undefined);
  try {
    const opened = await send<OpenedInfo>({ type: "open", file }, id);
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

/** Up to 200 records from `from`; fewer near the end, none if no file is open. */
export function fetchRows(from: number, count: number): Promise<RowView[]> {
  return send<RowView[]>({ type: "rows", from, count });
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
export const engine = { phase, progress, info, error, generation, fields };
