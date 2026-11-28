/**
 * The page's only connection to the engine. Wraps the coordinator worker in
 * promises and exposes Solid signals the screen reacts to. Components never
 * talk to a worker directly.
 */
import { createSignal } from "solid-js";
import type { OpenedInfo, RowView, UiEvent, UiRequest } from "./protocol/messages";

/** What the app is doing right now. */
export type Phase = "idle" | "decompress" | "index" | "ready" | "error";

/** A request waiting for the coordinator's reply. */
interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/** Raised for a request that a newer request made pointless. */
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
/** Goes up by one each time a file finishes opening, so caches know to reset. */
const [generation, setGeneration] = createSignal(0);

/** Settles the waiting request `id` with `value`, or with `failure` if given. */
function settle(id: number, value: unknown, failure?: Error): void {
  const waiting = pending.get(id);
  if (!waiting) return;
  pending.delete(id);
  if (failure) waiting.reject(failure);
  else waiting.resolve(value);
}

/** Routes each coordinator message to the request waiting for it. */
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

/**
 * If the coordinator itself crashes, fails every waiting request and shows the
 * error, so the page never waits forever.
 */
worker.onerror = (event) => {
  event.preventDefault();
  const failure = new Error(`The engine stopped unexpectedly: ${event.message}`);
  for (const id of [...pending.keys()]) settle(id, undefined, failure);
  setError(failure.message);
  setPhase("error");
};

/** Removes `id` from each member of a union of request types. */
type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never;
/** A request as the page writes it; `id` is added when it is sent. */
type Request = WithoutId<UiRequest>;

/** Sends `request` to the coordinator and resolves with its reply. */
function send<T>(request: Request, id = nextId++): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
    worker.postMessage({ ...request, id } as UiRequest);
  });
}

/**
 * Opens `file`, replacing any open file. Updates the signals as it goes: phase,
 * progress, then info on success or error on failure. If another file is
 * opened before this one finishes, this one's result is discarded.
 */
export async function openFile(file: File): Promise<void> {
  const id = nextId++;
  latestOpenId = id;
  setError(null);
  setInfo(null);
  setPhase("index");
  setProgress({ bytesDone: 0, bytesTotal: file.size, mbPerSec: 0 });
  // Asks the browser to keep unpacked copies rather than clear them when space
  // runs low. Only the page can ask; a refusal changes nothing, so it is ignored.
  navigator.storage?.persist?.().catch(() => undefined);
  try {
    const opened = await send<OpenedInfo>({ type: "open", file }, id);
    if (id !== latestOpenId) return;
    setInfo(opened);
    setGeneration((g) => g + 1);
    setPhase("ready");
  } catch (err) {
    if (id !== latestOpenId || err instanceof SupersededError) return;
    setError(err instanceof Error ? err.message : String(err));
    setPhase("error");
  }
}

/**
 * Fetches up to `count` lines (at most 200) starting at line `from` of the open
 * file. Resolves with fewer lines near the end of the file, or none if no file
 * is open. Rejects if a shard fails.
 */
export function fetchRows(from: number, count: number): Promise<RowView[]> {
  return send<RowView[]>({ type: "rows", from, count });
}

/** Read-only signals describing the engine's state, for the screen to show. */
export const engine = { phase, progress, info, error, generation };
