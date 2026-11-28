/// <reference lib="webworker" />
/**
 * The coordinator worker: owns the open file, unpacks gzip files into the
 * browser's private storage, detects the format, splits the file into slices
 * on record boundaries, starts one shard per slice and routes line requests.
 * It is the only part that sees the whole file.
 */
import { firstRecordStart, isGzip, sniffFormat } from "../wasm/pkg/bytesift_wasm.js";
import { compileEngine, startEngine } from "./wasm";
import {
  MAX_ROWS_PER_REQUEST,
  type Format,
  type OpenedInfo,
  type RowView,
  type ShardEvent,
  type ShardRequest,
  type UiEvent,
  type UiRequest,
} from "../protocol/messages";

/** Most shard workers per file. */
const MAX_SHARDS = 8;
/** Files smaller than this use one shard: starting more costs more than it saves. */
const SINGLE_SHARD_BELOW_BYTES = 32 * 1024 * 1024;
/** Bytes read from the start of the file to detect its format. */
const SNIFF_BYTES = 1024 * 1024;
/** Bytes read at a time when moving a slice boundary onto a record start. */
const SNAP_WINDOW_BYTES = 64 * 1024;
/** How often progress is reported to the page, in milliseconds. */
const PROGRESS_EVERY_MS = 250;
/** Longest wait for another tab to finish unpacking the same file. */
const UNPACK_LOCK_TIMEOUT_MS = 10 * 60 * 1000;
/** Version of the stored-copy format. Bump it to make old copies invalid. */
const STORED_COPY_VERSION = 1;

/** Raised when a newer `open` replaces the one in progress. */
class SupersededError extends Error {
  constructor() {
    super("A newer file was opened.");
  }
}

/** A row request waiting for a shard's reply. */
interface PendingRows {
  resolve: (rows: { text: string; truncated: boolean }[]) => void;
  reject: (error: Error) => void;
}

/** One shard worker and the slice it owns. */
interface ShardHandle {
  worker: Worker;
  records: number;
  /** Line number, in the whole file, of this shard's first line. */
  firstRow: number;
  /** Row requests sent to this shard and not yet answered, by request id. */
  pending: Map<number, PendingRows>;
}

/**
 * Everything belonging to one opened file. Each `open` gets a fresh session, so
 * work left over from an older file can never touch the current one.
 */
interface Session {
  shards: ShardHandle[];
  /** False until every shard has finished indexing. */
  ready: boolean;
}

let session: Session | null = null;
let nextShardRequestId = 1;
/** Compiled once when the worker starts, and shared with every shard. */
const enginePromise = compileEngine().then(async (module) => {
  await startEngine(module); // The coordinator's own copy: detection, boundaries.
  return module;
});

/** Sends `message` to the page. */
const send = (message: UiEvent) => postMessage(message);

/**
 * Handles one request from the page and always replies, with a result or an
 * error carrying the request's id. Requests run concurrently. Opens are kept
 * apart by sessions, and a superseded open replies with `superseded: true`.
 */
onmessage = async (event: MessageEvent<UiRequest>) => {
  const request = event.data;
  try {
    if (request.type === "open") {
      send({ type: "opened", id: request.id, info: await open(request.file) });
    } else if (request.type === "rows") {
      const rows = await readRows(request.from, request.count);
      send({ type: "rows", id: request.id, from: request.from, rows });
    } else {
      closeSession();
    }
  } catch (err) {
    send({
      type: "error",
      id: request.id,
      message: err instanceof Error ? err.message : String(err),
      superseded: err instanceof SupersededError,
    });
  }
};

// ---------------------------------------------------------------- opening

/**
 * Opens `original`: unpacks it if gzipped, detects the format, splits it and
 * indexes every slice in parallel. Replaces any previously open file.
 * Throws {@link SupersededError} if another file is opened before this finishes.
 */
async function open(original: File): Promise<OpenedInfo> {
  closeSession();
  const mine: Session = { shards: [], ready: false };
  session = mine;
  const stillCurrent = () => {
    if (session !== mine) throw new SupersededError();
  };

  const module = await enginePromise;
  const head = new Uint8Array(await original.slice(0, 2).arrayBuffer());
  const gzipped = isGzip(head);
  const file = gzipped ? await unpackToStorage(original, stillCurrent) : original;
  stillCurrent();

  const sample = new Uint8Array(await file.slice(0, SNIFF_BYTES).arrayBuffer());
  const format = sniffFormat(sample) as Format;
  // CSV values may contain line breaks, so CSV is split safely only once the CSV
  // reader exists (M2). Until then a CSV file gets one shard.
  const wantedShards =
    format === "csv" || file.size < SINGLE_SHARD_BELOW_BYTES
      ? 1
      : Math.min(navigator.hardwareConcurrency || 4, MAX_SHARDS);
  const slices = await planSlices(file, wantedShards);
  stillCurrent();

  const started = performance.now();
  const results = await indexSlices(mine, module, file, slices, averageRecordBytes(sample));
  stillCurrent();
  const indexMs = performance.now() - started;

  let firstRow = 0;
  for (const shard of mine.shards) {
    shard.firstRow = firstRow;
    firstRow += shard.records;
  }
  mine.ready = true;
  return {
    name: original.name,
    size: file.size,
    compressedSize: gzipped ? original.size : undefined,
    format,
    rows: firstRow,
    shards: mine.shards.length,
    indexMs,
    indexBytes: results.reduce((sum, r) => sum + r.indexBytes, 0),
    wasmBytes: results.reduce((sum, r) => sum + r.wasmBytes, 0),
  };
}

/** Returns the average line length in `sample`, or 256 if it has no line break. */
function averageRecordBytes(sample: Uint8Array): number {
  let newlines = 0;
  for (const byte of sample) if (byte === 10) newlines++;
  return newlines > 0 ? sample.length / newlines : 256;
}

/**
 * Splits `[0, file.size)` into about `count` slices of equal size, moving each
 * boundary forward to the next record start. Returns `[start, end]` pairs that
 * cover the whole file without overlap.
 */
async function planSlices(file: File, count: number): Promise<[number, number][]> {
  const starts = [0];
  for (let k = 1; k < count; k++) {
    const snapped = await nextRecordStart(file, Math.floor((file.size * k) / count));
    const previous = starts[starts.length - 1]!;
    if (snapped !== null && snapped > previous && snapped < file.size) starts.push(snapped);
  }
  return starts.map((start, i) => [start, starts[i + 1] ?? file.size]);
}

/**
 * Returns the first record start at or after byte `proposed`, or null if no
 * line break follows it. Reads 64 KB at a time until one is found.
 */
async function nextRecordStart(file: File, proposed: number): Promise<number | null> {
  // Start one byte early, so a boundary that already follows a line break stays.
  for (let from = proposed - 1; from < file.size; from += SNAP_WINDOW_BYTES) {
    const window = new Uint8Array(await file.slice(from, from + SNAP_WINDOW_BYTES).arrayBuffer());
    const offset = firstRecordStart(window, false);
    if (offset >= 0) return from + offset;
  }
  return null;
}

/**
 * Starts one shard per slice in `target`, has each index its slice, and reports
 * combined progress. Resolves with each shard's memory figures once all are
 * done. Rejects as soon as any shard fails.
 */
function indexSlices(
  target: Session,
  module: WebAssembly.Module,
  file: File,
  slices: [number, number][],
  averageBytes: number,
): Promise<{ indexBytes: number; wasmBytes: number }[]> {
  const bytesDone = new Array<number>(slices.length).fill(0);
  const started = performance.now();
  let lastReport = 0;
  const reportProgress = () => {
    const now = performance.now();
    if (now - lastReport < PROGRESS_EVERY_MS) return;
    lastReport = now;
    const done = bytesDone.reduce((sum, b) => sum + b, 0);
    const seconds = Math.max((now - started) / 1000, 1e-3);
    send({
      type: "progress",
      phase: "index",
      bytesDone: done,
      bytesTotal: file.size,
      mbPerSec: done / 1048576 / seconds,
    });
  };

  return Promise.all(
    slices.map(
      ([start, end], i) =>
        new Promise<{ indexBytes: number; wasmBytes: number }>((resolve, reject) => {
          const worker = new Worker(new URL("./shard.ts", import.meta.url), { type: "module" });
          const shard: ShardHandle = { worker, records: 0, firstRow: 0, pending: new Map() };
          target.shards[i] = shard;
          const failAll = (error: Error) => {
            for (const waiting of shard.pending.values()) waiting.reject(error);
            shard.pending.clear();
            reject(error);
          };
          worker.onmessage = (event: MessageEvent<ShardEvent>) => {
            const message = event.data;
            if (message.type === "progress") {
              bytesDone[i] = message.bytesDone;
              reportProgress();
            } else if (message.type === "indexed") {
              shard.records = message.records;
              resolve({ indexBytes: message.indexBytes, wasmBytes: message.wasmBytes });
            } else if (message.type === "rows") {
              shard.pending.get(message.reqId)?.resolve(message.rows);
              shard.pending.delete(message.reqId);
            } else if (message.reqId !== undefined) {
              shard.pending.get(message.reqId)?.reject(new Error(message.message));
              shard.pending.delete(message.reqId);
            } else {
              failAll(new Error(`Shard ${i + 1} failed: ${message.message}`));
            }
          };
          worker.onerror = (event) => {
            event.preventDefault();
            failAll(new Error(`Shard ${i + 1} stopped unexpectedly: ${event.message}`));
          };
          const init: ShardRequest = {
            type: "init",
            shard: i,
            module,
            file,
            start,
            end,
            averageRecordBytes: averageBytes,
          };
          worker.postMessage(init);
        }),
    ),
  );
}

/** Stops every shard of the open file and fails their waiting requests. */
function closeSession(): void {
  if (!session) return;
  for (const shard of session.shards) {
    shard.worker.terminate();
    for (const waiting of shard.pending.values()) waiting.reject(new SupersededError());
  }
  session = null;
}

// ---------------------------------------------------------------- reading lines

/**
 * Returns up to `count` lines (capped at 200) starting at line `from` of the
 * whole file. A range that crosses into the next shard is fetched as one batch
 * per shard. Returns an empty list if no file is ready.
 */
async function readRows(from: number, count: number): Promise<RowView[]> {
  const current = session;
  if (!current?.ready || current.shards.length === 0) return [];
  const last = current.shards[current.shards.length - 1]!;
  const total = last.firstRow + last.records;
  const wanted = Math.min(count, MAX_ROWS_PER_REQUEST, Math.max(0, total - from));

  const rows: RowView[] = [];
  let row = from;
  while (rows.length < wanted) {
    const shard = shardHolding(current, row);
    const local = row - shard.firstRow;
    const batch = Math.min(wanted - rows.length, shard.records - local);
    const got = await askShard(shard, local, batch);
    got.forEach((r, k) => rows.push({ row: row + k, ...r }));
    if (got.length < batch) break; // The shard could not supply more.
    row += batch;
  }
  return rows;
}

/** Returns the shard in `current` whose slice holds whole-file line `row`. */
function shardHolding(current: Session, row: number): ShardHandle {
  let low = 0;
  let high = current.shards.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (current.shards[mid]!.firstRow <= row) low = mid;
    else high = mid - 1;
  }
  return current.shards[low]!;
}

/** Asks `shard` for `count` lines from its line `localFrom`, in one message. */
function askShard(shard: ShardHandle, localFrom: number, count: number) {
  return new Promise<{ text: string; truncated: boolean }[]>((resolve, reject) => {
    const reqId = nextShardRequestId++;
    shard.pending.set(reqId, { resolve, reject });
    const request: ShardRequest = { type: "rows", reqId, localFrom, count };
    shard.worker.postMessage(request);
  });
}

// ---------------------------------------------------------------- gzip

/**
 * Returns an unpacked copy of the gzip file `gz`, kept in the browser's private
 * storage and reused if a valid copy already exists.
 *
 * Writes follow ACID rules: one writer at a time across tabs (a named lock with
 * a time limit), data flushed before a "complete" marker is written, and a
 * stored copy used only if its marker matches its real size and format version.
 * A failed unpack removes its partial copy. `stillCurrent` throws if a newer
 * file has been opened, which stops the unpack early.
 */
async function unpackToStorage(gz: File, stillCurrent: () => void): Promise<File> {
  const root = await navigator.storage.getDirectory();
  const key = `unpacked-${gz.size}-${gz.lastModified}-${gz.name.replace(/[^\w.-]/g, "_")}`;
  const markerName = `${key}.complete`;

  const reuse = await validStoredCopy(root, key, markerName);
  if (reuse) return reuse;

  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), UNPACK_LOCK_TIMEOUT_MS);
  try {
    return await navigator.locks.request(
      `bytesift:${key}`,
      { mode: "exclusive", signal: timeout.signal },
      async () => {
        clearTimeout(timer);
        // Another tab may have finished the same file while this one waited.
        return (
          (await validStoredCopy(root, key, markerName)) ??
          (await unpack(gz, root, key, markerName, stillCurrent))
        );
      },
    );
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new Error(
        `Another tab has been unpacking ${gz.name} for over ten minutes. ` +
          "Close other bytesift tabs and try again.",
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Returns the stored copy named `key` if its marker exists and agrees with it
 * (same size, same format version). Otherwise returns null, so the caller
 * rebuilds it.
 */
async function validStoredCopy(
  root: FileSystemDirectoryHandle,
  key: string,
  markerName: string,
): Promise<File | null> {
  try {
    const marker = await (await root.getFileHandle(markerName)).getFile();
    const { size, version } = JSON.parse(await marker.text()) as { size: number; version: number };
    const copy = await (await root.getFileHandle(key)).getFile();
    return version === STORED_COPY_VERSION && copy.size === size ? copy : null;
  } catch {
    // A missing or unreadable marker or copy simply means there is no valid copy.
    return null;
  }
}

/**
 * Unpacks `gz` into a stored file named `key`, flushes it, then writes the
 * marker. Must run while holding the lock for `key`. Checks free space first.
 * On failure, removes the partial copy and its marker, then rethrows.
 */
async function unpack(
  gz: File,
  root: FileSystemDirectoryHandle,
  key: string,
  markerName: string,
  stillCurrent: () => void,
): Promise<File> {
  const { usage = 0, quota = Number.POSITIVE_INFINITY } = await navigator.storage.estimate();
  if (quota - usage < gz.size) {
    const free = ((quota - usage) / 1048576).toFixed(0);
    const needed = (gz.size / 1048576).toFixed(0);
    throw new Error(
      `Not enough browser storage to unpack ${gz.name}: ${free} MB free, ` +
        `at least ${needed} MB needed.`,
    );
  }

  // Remove any old marker first, so a crash mid-write never leaves one behind.
  await root.removeEntry(markerName).catch(() => {
    /* No old marker: nothing to remove. */
  });
  const handle = await root.getFileHandle(key, { create: true });
  const access = await handle.createSyncAccessHandle();
  let written = 0;
  try {
    access.truncate(0);
    const reader = gz.stream().pipeThrough(new DecompressionStream("gzip")).getReader();
    const started = performance.now();
    let lastReport = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      stillCurrent();
      written += access.write(value, { at: written });
      const now = performance.now();
      if (now - lastReport > PROGRESS_EVERY_MS) {
        lastReport = now;
        const seconds = Math.max((now - started) / 1000, 1e-3);
        send({
          type: "progress",
          phase: "decompress",
          bytesDone: written,
          bytesTotal: 0,
          mbPerSec: written / 1048576 / seconds,
        });
      }
    }
    access.flush();
  } catch (err) {
    access.close();
    await root.removeEntry(key).catch(() => {
      /* Already gone: nothing left to clean up. */
    });
    throw err;
  }
  access.close();

  // Written with the same sync access handle API as the data, which every
  // target browser supports inside workers.
  const markerHandle = await root.getFileHandle(markerName, { create: true });
  const markerAccess = await markerHandle.createSyncAccessHandle();
  try {
    const body = new TextEncoder().encode(
      JSON.stringify({ size: written, version: STORED_COPY_VERSION }),
    );
    markerAccess.truncate(0);
    markerAccess.write(body, { at: 0 });
    markerAccess.flush();
  } finally {
    markerAccess.close();
  }
  return handle.getFile();
}
