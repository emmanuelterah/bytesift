/**
 * The page's only connection to the engine: the coordinator worker wrapped in
 * promises, plus Solid signals for the screen. Components never talk to a
 * worker directly.
 */
import { createSignal } from "solid-js";
import type {
  FieldsReady,
  OpenedInfo,
  RowView,
  UiEvent,
  UiRequest,
} from "./protocol/messages";

/** What the app is doing. */
export type Phase = "idle" | "decompress" | "index" | "ready" | "error";

/** Where the open file's kept fields are; they fill in after it opens. */
export type FieldsState =
  | { status: "none" }
  | { status: "reading"; bytesDone: number; bytesTotal: number }
  | { status: "ready"; ready: FieldsReady }
  | { status: "failed"; message: string };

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
const pending = new Map<number, Pending>();

const [phase, setPhase] = createSignal<Phase>("idle");
const [progress, setProgress] = createSignal({ bytesDone: 0, bytesTotal: 0, mbPerSec: 0 });
const [info, setInfo] = createSignal<OpenedInfo | null>(null);
const [error, setError] = createSignal<string | null>(null);
const [fields, setFields] = createSignal<FieldsState>({ status: "none" });
/** Bumped each time a file finishes opening, so caches know to reset. */
const [generation, setGeneration] = createSignal(0);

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
    case "fieldsProgress":
      if (message.openId !== latestOpenId) break;
      setFields({
        status: "reading",
        bytesDone: message.bytesDone,
        bytesTotal: message.bytesTotal,
      });
      break;
    case "fieldsReady":
      if (message.openId === latestOpenId) setFields({ status: "ready", ready: message.ready });
      break;
    case "fieldsFailed":
      if (message.openId === latestOpenId) {
        setFields({ status: "failed", message: message.message });
      }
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
    if (opened.fields.length > 0 && fields().status === "none") {
      setFields({ status: "reading", bytesDone: 0, bytesTotal: opened.size });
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

/** Read-only state for the screen. */
export const engine = { phase, progress, info, error, generation, fields };
