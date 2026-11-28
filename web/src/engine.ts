/**
 * The UI's only door to the engine: wraps the coordinator worker in a promise
 * API and exposes Solid signals. Components never see a Worker.
 */
import { createSignal } from "solid-js";
import type { OpenedInfo, RowView, UiEvent, UiRequest } from "./protocol/messages";

export type Phase = "idle" | "decompress" | "index" | "ready" | "error";

const worker = new Worker(new URL("./workers/coordinator.ts", import.meta.url), {
  type: "module",
});

let nextId = 1;
const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

const [phase, setPhase] = createSignal<Phase>("idle");
const [progress, setProgress] = createSignal({ bytesDone: 0, bytesTotal: 0, mbPerSec: 0 });
const [info, setInfo] = createSignal<OpenedInfo | null>(null);
const [error, setError] = createSignal<string | null>(null);
/** Bumped on every open, so row caches know to throw everything away. */
const [generation, setGeneration] = createSignal(0);

worker.onmessage = (e: MessageEvent<UiEvent>) => {
  const m = e.data;
  switch (m.type) {
    case "progress":
      setPhase(m.phase);
      setProgress({ bytesDone: m.bytesDone, bytesTotal: m.bytesTotal, mbPerSec: m.mbPerSec });
      break;
    case "opened":
      pending.get(m.id)?.resolve(m.info);
      pending.delete(m.id);
      break;
    case "rows":
      pending.get(m.id)?.resolve(m.rows);
      pending.delete(m.id);
      break;
    case "error":
      pending.get(m.id)?.reject(new Error(m.message));
      pending.delete(m.id);
      break;
  }
};

type Req = UiRequest extends infer R ? (R extends { id: number } ? Omit<R, "id"> : never) : never;

function request<T>(msg: Req): Promise<T> {
  const id = nextId++;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker.postMessage({ ...msg, id } as UiRequest);
  });
}

export async function openFile(file: File): Promise<void> {
  setError(null);
  setInfo(null);
  setPhase("index");
  setProgress({ bytesDone: 0, bytesTotal: file.size, mbPerSec: 0 });
  // Ask the browser not to evict OPFS copies (gunzipped files) mid-session.
  // Only available on the window, not in workers.
  navigator.storage?.persist?.().catch(() => {});
  try {
    const opened = await request<OpenedInfo>({ type: "open", file });
    setInfo(opened);
    setGeneration((g) => g + 1);
    setPhase("ready");
  } catch (err) {
    setError(err instanceof Error ? err.message : String(err));
    setPhase("error");
  }
}

export function fetchRows(from: number, count: number): Promise<RowView[]> {
  return request<RowView[]>({ type: "rows", from, count });
}

export const engine = { phase, progress, info, error, generation };
