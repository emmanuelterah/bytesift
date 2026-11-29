/// <reference lib="webworker" />
/**
 * The coordinator worker, the only part that sees the whole file: unpacks gzip
 * into private storage, detects the format, splits the file on record
 * boundaries, runs one shard per slice and routes row requests.
 */
import {
  surveyFields,
  csvHeaderEnd,
  findRecords,
  firstRecordStart,
  guessCsvRecordStart,
  isGzip,
  nextRecordStart,
  sniffFormat,
} from "../wasm/pkg/bytesift_wasm.js";
import { compileEngine, startEngine } from "./wasm";
import {
  MAX_ROWS_PER_REQUEST,
  type Candidate,
  type FieldSpec,
  type Format,
  MAX_KEPT_FIELDS,
  type OpenedInfo,
  type RowView,
  type ShardRow,
  type ShardEvent,
  type ShardRequest,
  type UiEvent,
  type UiRequest,
} from "../protocol/messages";

const MAX_SHARDS = 8;
/** Below this, starting more shards costs more than it saves. */
const SINGLE_SHARD_BELOW_BYTES = 32 * 1024 * 1024;
const SNIFF_BYTES = 1024 * 1024;
const SNAP_WINDOW_BYTES = 64 * 1024;
const PROGRESS_EVERY_MS = 250;
/** For another tab to finish unpacking the same file. */
const UNPACK_LOCK_TIMEOUT_MS = 10 * 60 * 1000;
/** Bump to make old stored copies invalid. */
const STORED_COPY_VERSION = 1;

/** A newer `open` replaced this one. */
class SupersededError extends Error {
  constructor() {
    super("A newer file was opened.");
  }
}

/** A row request awaiting a shard's reply. */
interface PendingRows {
  resolve: (rows: ShardRow[]) => void;
  reject: (error: Error) => void;
}

/** A shard worker and its slice. */
interface ShardHandle {
  worker: Worker;
  slice: Slice;
  records: number;
  /** Whole-file row number of this shard's first record. */
  firstRow: number;
  /** Unanswered row requests, by id. */
  pending: Map<number, PendingRows>;
  /** Receives this shard's second-pass messages, once they are asked for. */
  onFields?: (message: FieldsMessage) => void;
}

/** A shard's messages about storing fields. */
type FieldsMessage = Extract<
  ShardEvent,
  { type: "fieldsProgress" | "fieldsStored" | "fieldsFailed" }
>;

/** `[start, end)` in bytes. */
type Slice = [number, number];

/** A shard that finished indexing. */
interface IndexedShard {
  shard: ShardHandle;
  indexBytes: number;
  wasmBytes: number;
  quotes: number;
}

/**
 * One opened file. Each `open` gets a fresh session, so work left over from an
 * older file can never touch the current one.
 */
interface Session {
  /** In file order, set once indexing is done. */
  shards: ShardHandle[];
  /** Every running worker, so closing can stop them all at any point. */
  workers: Set<Worker>;
  ready: boolean;
  /** Every field found when opening, for the field picker. */
  candidates: Candidate[];
  /** The run whose messages are passed on; see `storeFields`. */
  fieldsRun: number;
  /** Bytes the shards index, and so read again for fields. */
  bytes: number;
}

let session: Session | null = null;
/** The `open` request that `session` belongs to; field messages name it. */
let latestOpenId = 0;
let nextShardRequestId = 1;
/** Compiled once and shared with every shard. */
const enginePromise = compileEngine().then(async (module) => {
  await startEngine(module); // For detection and boundaries.
  return module;
});

const send = (message: UiEvent) => postMessage(message);

/**
 * Always replies, with a result or an error carrying the request's id.
 * Requests run concurrently; a superseded open replies `superseded: true`.
 */
onmessage = async (event: MessageEvent<UiRequest>) => {
  const request = event.data;
  try {
    if (request.type === "open") {
      const info = await open(request.file);
      send({ type: "opened", id: request.id, info });
      latestOpenId = request.id;
      if (info.kept.length > 0) storeFields(request.id, info.kept);
    } else if (request.type === "setFields") {
      const started = storeFields(latestOpenId, request.kept);
      send({ type: "fieldsStarted", id: request.id, ...started });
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

/**
 * Opens `original`, replacing any open file, and indexes it in parallel.
 * Throws {@link SupersededError} if another file is opened first.
 */
async function open(original: File): Promise<OpenedInfo> {
  closeSession();
  const mine: Session = {
    shards: [],
    workers: new Set(),
    ready: false,
    candidates: [],
    fieldsRun: 0,
    bytes: 0,
  };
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
  const whole = sample.length >= file.size;
  const { dataStart, header, headerRecord } =
    format === "csv" ? csvHeader(sample, whole) : { dataStart: 0 };
  const { candidates, kept, sampled } = surveyFor(
    sample.subarray(dataStart),
    whole,
    format,
    headerRecord,
  );
  const wantedShards =
    file.size < SINGLE_SHARD_BELOW_BYTES
      ? 1
      : Math.min(navigator.hardwareConcurrency || 4, MAX_SHARDS);
  const slices = await planSlices(file, dataStart, wantedShards, format);
  stillCurrent();

  const started = performance.now();
  const averageBytes = averageRecordBytes(sample);
  const index = (todo: Slice[]) =>
    indexSlices(mine, module, file, todo, { averageBytes, format });
  let done = await index(slices);
  stillCurrent();
  let repairedBoundaries = 0;
  if (format === "csv") {
    const repaired = await repairCsvSlices(mine, file, done, index);
    stillCurrent();
    done = repaired.done;
    repairedBoundaries = repaired.moved;
  }
  const indexMs = performance.now() - started;

  mine.shards = done.map((d) => d.shard);
  let firstRow = 0;
  for (const shard of mine.shards) {
    shard.firstRow = firstRow;
    firstRow += shard.records;
  }
  mine.ready = true;
  mine.candidates = candidates;
  mine.bytes = file.size - dataStart;
  return {
    name: original.name,
    size: file.size,
    compressedSize: gzipped ? original.size : undefined,
    format,
    header,
    rows: firstRow,
    shards: mine.shards.length,
    repairedBoundaries,
    indexMs,
    candidates,
    sampled,
    kept,
    indexBytes: done.reduce((sum, d) => sum + d.indexBytes, 0),
    wasmBytes: done.reduce((sum, d) => sum + d.wasmBytes, 0),
  };
}

/** Numbers each request to store fields, across files, so replies can't mix. */
let lastFieldsRun = 0;

/**
 * Has every shard of the open file read its slice again and store the
 * candidates at `kept` (indexes into the session's candidates), replacing any
 * stored. Reports progress and the result to the page under `openId` and the
 * new run number, which it returns with `kept` in stored order: time first,
 * then level, then the rest as given. Messages stop if another file is opened
 * or another run starts. Throws if `kept` names a field that can't be kept,
 * names one twice, or holds more than eight.
 */
function storeFields(openId: number, kept: number[]): { run: number; kept: number[] } {
  const current = session;
  if (!current?.ready) throw new Error("No file is open.");
  const ordered = orderKept(current.candidates, kept);
  const run = ++lastFieldsRun;
  current.fieldsRun = run;
  const fields: FieldSpec[] = ordered.map((i) => {
    const c = current.candidates[i]!;
    return { name: c.name, kind: c.kind, column: c.column };
  });
  const shards = current.shards;
  const bytesDone = new Array<number>(shards.length).fill(0);
  const stored: Extract<FieldsMessage, { type: "fieldsStored" }>[] = [];
  const started = performance.now();
  let lastReport = 0;
  let failed = false;
  const stillCurrent = () => session === current && current.fieldsRun === run && !failed;

  shards.forEach((shard, i) => {
    shard.onFields = (message) => {
      if (message.run !== run || !stillCurrent()) return;
      if (message.type === "fieldsProgress") {
        bytesDone[i] = message.bytesDone;
        const now = performance.now();
        if (now - lastReport < PROGRESS_EVERY_MS) return;
        lastReport = now;
        const done = bytesDone.reduce((sum, b) => sum + b, 0);
        send({ type: "fieldsProgress", openId, run, bytesDone: done, bytesTotal: current.bytes });
      } else if (message.type === "fieldsFailed") {
        failed = true;
        send({ type: "fieldsFailed", openId, run, message: `Shard ${i + 1}: ${message.message}` });
      } else {
        stored[i] = message;
        if (stored.filter(Boolean).length < shards.length) return;
        send({
          type: "fieldsReady",
          openId,
          run,
          ready: {
            kept: ordered,
            fields: fields.map((field, f) => ({
              ...field,
              // Widening only ever raises the code (small number 2 to number 3).
              kind: Math.max(field.kind, ...stored.map((s) => s.storedKinds[f] ?? field.kind)),
              missing: stored.reduce((sum, s) => sum + (s.missing[f] ?? 0), 0),
            })),
            fieldBytes: stored.reduce((sum, s) => sum + s.fieldBytes, 0),
            wasmBytes: stored.reduce((sum, s) => sum + s.wasmBytes, 0),
            fieldsMs: performance.now() - started,
          },
        });
      }
    };
    const request: ShardRequest = { type: "storeFields", run, fields };
    shard.worker.postMessage(request);
  });
  return { run, kept: ordered };
}

/**
 * Checks `kept` against `candidates` and orders it: time first, then level,
 * then the rest as given. Throws naming the problem.
 */
function orderKept(candidates: Candidate[], kept: number[]): number[] {
  if (kept.length > MAX_KEPT_FIELDS) {
    throw new Error(`At most ${MAX_KEPT_FIELDS} fields can be kept.`);
  }
  if (new Set(kept).size !== kept.length) throw new Error("A field was chosen twice.");
  for (const i of kept) {
    const c = candidates[i];
    if (!c || c.kind === 255) {
      throw new Error(`Field ${c ? `"${c.name}"` : i} can't be kept${c ? `: ${c.refusal}` : ""}.`);
    }
  }
  const rank = (i: number) => Math.min(candidates[i]!.kind, 2);
  return [...kept].sort((a, b) => rank(a) - rank(b));
}

/** Every field in the records in `records`, and the indexes of those to keep. */
function surveyFor(
  records: Uint8Array,
  whole: boolean,
  format: Format,
  headerRecord: Uint8Array | undefined,
): { candidates: Candidate[]; kept: number[]; sampled: number } {
  const survey = surveyFields(records, whole, format, headerRecord ?? new Uint8Array());
  try {
    const candidates = Array.from({ length: survey.len() }, (_, i) => ({
      name: survey.name(i),
      column: survey.column(i),
      present: survey.present(i),
      kind: survey.kind(i),
      refusal: survey.refusal(i),
    }));
    return { candidates, kept: Array.from(survey.chosen()), sampled: survey.sampled() };
  } finally {
    survey.free();
  }
}

/**
 * Returns where the first record after the header starts, and the header as
 * text and as bytes. Throws if the header doesn't end within `sample`.
 */
function csvHeader(
  sample: Uint8Array,
  wholeFile: boolean,
): { dataStart: number; header: string; headerRecord: Uint8Array } {
  const end = csvHeaderEnd(sample, wholeFile);
  if (end < 0) {
    throw new Error("The CSV header row is longer than 1 MB, so the file can't be read as CSV.");
  }
  const headerBytes = sample.subarray(0, end);
  const span = findRecords(headerBytes, 0, 1, true, "csv");
  const headerRecord = headerBytes.subarray(span[0] ?? 0, span[1] ?? 0);
  return { dataStart: end, header: new TextDecoder().decode(headerRecord), headerRecord };
}

/** 256 if `sample` has no line break. */
function averageRecordBytes(sample: Uint8Array): number {
  let newlines = 0;
  for (const byte of sample) if (byte === 10) newlines++;
  return newlines > 0 ? sample.length / newlines : 256;
}

/**
 * Splits `[dataStart, file.size)` into about `count` equal slices, each cut
 * moved forward to a record start (guessed, for CSV).
 */
async function planSlices(
  file: File,
  dataStart: number,
  count: number,
  format: Format,
): Promise<Slice[]> {
  const starts = [dataStart];
  const span = file.size - dataStart;
  for (let k = 1; k < count; k++) {
    const proposed = dataStart + Math.floor((span * k) / count);
    const snapped = await snapToRecordStart(file, proposed, format);
    const previous = starts[starts.length - 1]!;
    if (snapped !== null && snapped > previous && snapped < file.size) starts.push(snapped);
  }
  return starts.map((start, i) => [start, starts[i + 1] ?? file.size]);
}

/**
 * The first record start at or after `proposed`, or null if no line break
 * follows. For CSV it is a guess that {@link repairCsvSlices} checks.
 */
async function snapToRecordStart(
  file: File,
  proposed: number,
  format: Format,
): Promise<number | null> {
  // One byte early, so a boundary already following a line break stays.
  for (let from = proposed - 1; from < file.size; from += SNAP_WINDOW_BYTES) {
    const window = new Uint8Array(await file.slice(from, from + SNAP_WINDOW_BYTES).arrayBuffer());
    const offset = format === "csv" ? guessCsvRecordStart(window) : firstRecordStart(window, false);
    if (offset >= 0) return from + offset;
  }
  return null;
}

/**
 * Checks every CSV shard start and fixes the wrong ones.
 *
 * A start is right exactly when an even number of `"` bytes comes before it,
 * which the shards' own quote counts tell at no extra reading. A wrong start
 * moves to the next real record start, and only shards whose ranges changed
 * are indexed again. Returns the final shards and how many starts moved.
 */
async function repairCsvSlices(
  target: Session,
  file: File,
  done: IndexedShard[],
  index: (slices: Slice[]) => Promise<IndexedShard[]>,
): Promise<{ done: IndexedShard[]; moved: number }> {
  const starts = [done[0]!.shard.slice[0]];
  let quotesBefore = done[0]!.quotes;
  let moved = 0;
  for (const { shard, quotes } of done.slice(1)) {
    const planned = shard.slice[0];
    const start =
      quotesBefore % 2 === 0 ? planned : await scanToCsvRecordStart(file, planned, true);
    if (start !== planned) moved++;
    quotesBefore += quotes;
    if (start !== null && start > starts[starts.length - 1]! && start < file.size) {
      starts.push(start);
    }
  }
  if (moved === 0) return { done, moved };

  const slices: Slice[] = starts.map((start, i) => [start, starts[i + 1] ?? file.size]);
  const kept = new Map(done.map((d) => [d.shard.slice.join(), d]));
  for (const d of done) {
    if (!slices.some((slice) => slice.join() === d.shard.slice.join())) stopShard(target, d.shard);
  }
  const redone = await index(slices.filter((slice) => !kept.has(slice.join())));
  const bySlice = new Map(redone.map((d) => [d.shard.slice.join(), d]));
  return {
    done: slices.map((slice) => (kept.get(slice.join()) ?? bySlice.get(slice.join()))!),
    moved,
  };
}

/**
 * The first CSV record start at or after `from`, or null if the file ends
 * first. Carries the quote state from one 64 KB read to the next.
 */
async function scanToCsvRecordStart(
  file: File,
  from: number,
  inQuote: boolean,
): Promise<number | null> {
  let quoted = inQuote;
  for (let at = from; at < file.size; at += SNAP_WINDOW_BYTES) {
    const window = new Uint8Array(await file.slice(at, at + SNAP_WINDOW_BYTES).arrayBuffer());
    const found = nextRecordStart(window, quoted, "csv");
    if (found >= 0) return at + found;
    quoted = found === -2;
  }
  return null;
}

/**
 * Indexes each slice in its own shard, reporting combined progress. Resolves
 * with the shards in slice order; rejects as soon as any fails.
 */
function indexSlices(
  target: Session,
  module: WebAssembly.Module,
  file: File,
  slices: Slice[],
  how: { averageBytes: number; format: Format },
): Promise<IndexedShard[]> {
  const bytesDone = new Array<number>(slices.length).fill(0);
  const bytesTotal = slices.reduce((sum, [start, end]) => sum + end - start, 0);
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
      bytesTotal,
      mbPerSec: done / 1048576 / seconds,
    });
  };

  return Promise.all(
    slices.map(
      (slice, i) =>
        new Promise<IndexedShard>((resolve, reject) => {
          const worker = new Worker(new URL("./shard.ts", import.meta.url), { type: "module" });
          target.workers.add(worker);
          const shard: ShardHandle = { worker, slice, records: 0, firstRow: 0, pending: new Map() };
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
              resolve({
                shard,
                indexBytes: message.indexBytes,
                wasmBytes: message.wasmBytes,
                quotes: message.quotes,
              });
            } else if (
              message.type === "fieldsProgress" ||
              message.type === "fieldsStored" ||
              message.type === "fieldsFailed"
            ) {
              shard.onFields?.(message);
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
          const [start, end] = slice;
          const init: ShardRequest = {
            type: "init",
            shard: i,
            module,
            file,
            format: how.format,
            start,
            end,
            averageRecordBytes: how.averageBytes,
          };
          worker.postMessage(init);
        }),
    ),
  );
}

/** For a shard no longer needed. */
function stopShard(target: Session, shard: ShardHandle): void {
  shard.worker.terminate();
  target.workers.delete(shard.worker);
}

/** Stops every shard and fails their waiting requests. */
function closeSession(): void {
  if (!session) return;
  for (const worker of session.workers) worker.terminate();
  for (const shard of session.shards) {
    for (const waiting of shard.pending.values()) waiting.reject(new SupersededError());
  }
  session = null;
}

/**
 * Up to `count` records (at most 200) from whole-file row `from`, or none if no
 * file is ready. Each shard's part is one batch, or a few for records so long
 * that a batch would pass the 16 MB read limit.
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
    if (got.length === 0) break;
    row += got.length;
  }
  return rows;
}

/** Binary search over the shards' first rows. */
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

/** One message for the whole batch. */
function askShard(shard: ShardHandle, localFrom: number, count: number) {
  return new Promise<ShardRow[]>((resolve, reject) => {
    const reqId = nextShardRequestId++;
    shard.pending.set(reqId, { resolve, reject });
    const request: ShardRequest = { type: "rows", reqId, localFrom, count };
    shard.worker.postMessage(request);
  });
}

/**
 * Returns an unpacked copy of `gz` in private storage, reusing a valid one.
 *
 * ACID: one writer across tabs (a named lock with a time limit), data flushed
 * before a "complete" marker is written, and a copy used only if its marker
 * matches its size and format version. A failed unpack removes its partial
 * copy. `stillCurrent` throws to stop early when a newer file is opened.
 */
async function unpackToStorage(gz: File, stillCurrent: () => void): Promise<File> {
  const root = await navigator.storage.getDirectory().catch((err: unknown) => {
    // Private browsing and some embedded browsers refuse storage outright.
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `This browser won't give bytesift private storage, which it needs to unpack ` +
        `${gz.name}. Unpack the file yourself and open the result. (${reason})`,
    );
  });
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

/** The copy named `key` if its marker agrees on size and version, else null. */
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
    // A missing or unreadable marker or copy means there is no valid copy.
    return null;
  }
}

/**
 * Unpacks `gz` into `key`, flushes, then writes the marker. Must hold the lock
 * for `key`. On failure, removes the partial copy and rethrows.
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

  // First, so a crash mid-write never leaves a marker behind.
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

  // A sync access handle, as for the data: every target browser has it.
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
