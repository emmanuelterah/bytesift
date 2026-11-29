/// <reference lib="webworker" />
/**
 * A shard worker: indexes one slice of the file and reads records from it,
 * with its own engine and no shared memory. An adapter: it reads bytes, and
 * the engine decides where records are.
 */
import { Shard, findRecords, nextRecordStart } from "../wasm/pkg/bytesift_wasm.js";
import { startEngine } from "./wasm";
import {
  ROW_TEXT_LIMIT,
  type Format,
  type ShardEvent,
  type ShardRow,
  type ShardRequest,
} from "../protocol/messages";

const MIN_WINDOW_BYTES = 64 * 1024;
/**
 * Caps memory for an enormous record (a crafted file, or one with no line
 * breaks); longer records are shown cut short.
 */
const MAX_WINDOW_BYTES = 16 * 1024 * 1024;
/** UTF-8 uses up to 4 bytes per character. */
const MAX_DECODED_BYTES = ROW_TEXT_LIMIT * 4;
const PROGRESS_EVERY_MS = 100;

/** Set once `init` arrives. */
interface ShardState {
  id: number;
  index: Shard;
  /** Its size is the memory reserved, which grows as fields are stored. */
  memory: WebAssembly.Memory;
  file: File;
  format: Format;
  start: number;
  end: number;
  averageRecordBytes: number;
}

let state: ShardState | null = null;
const decoder = new TextDecoder("utf-8", { fatal: false });

const send = (message: ShardEvent) => postMessage(message);

/** A failure is reported with the request's id, so nothing waits forever. */
onmessage = async (event: MessageEvent<ShardRequest>) => {
  const request = event.data;
  try {
    if (request.type === "init") {
      await indexRange(request);
    } else if (request.type === "storeFields") {
      await storeFields(request);
    } else {
      const rows = await readRows(request);
      send({ type: "rows", reqId: request.reqId, rows: withFields(rows, request.localFrom) });
    }
  } catch (err) {
    send({
      type: "error",
      shard: state?.id ?? -1,
      reqId: request.type === "rows" ? request.reqId : undefined,
      message: err instanceof Error ? err.message : String(err),
    });
  }
};

/** The first pass: indexes the whole range, so rows can be shown. */
async function indexRange(request: Extract<ShardRequest, { type: "init" }>): Promise<void> {
  const engine = await startEngine(request.module);
  const estimatedRecords = Math.ceil((request.end - request.start) / request.averageRecordBytes);
  const index = new Shard(
    request.start,
    estimatedRecords,
    request.format,
    [],
    new Uint8Array(),
    new Int32Array(),
  );
  state = {
    id: request.shard,
    index,
    memory: engine.memory,
    file: request.file,
    format: request.format,
    start: request.start,
    end: request.end,
    averageRecordBytes: request.averageRecordBytes,
  };
  const shard = request.shard;
  await streamRange(
    (chunk) => index.push(chunk),
    (bytesDone) => send({ type: "progress", shard, bytesDone }),
  );
  index.finish();
  send({
    type: "indexed",
    shard,
    records: index.recordCount(),
    indexBytes: index.indexBytes(),
    wasmBytes: engine.memory.buffer.byteLength,
    quotes: index.quoteCount(),
  });
}

/** The newest `storeFields` run; an older run stops at its next chunk. */
let fieldsRun = 0;

/** Raised inside a run that a newer one replaced. */
class StoppedRun extends Error {}

/**
 * The second pass: reads the range again and stores `fields`, replacing any
 * stored. Row requests are answered between chunks, so scrolling keeps
 * working. Failures are reported as `fieldsFailed`, leaving the rows usable.
 */
async function storeFields(request: Extract<ShardRequest, { type: "storeFields" }>) {
  if (!state) throw new Error("This shard has not been given a file yet.");
  const { id: shard, index, memory } = state;
  const { run, fields } = request;
  fieldsRun = run;
  try {
    index.setFields(
      fields.map((f) => f.name),
      Uint8Array.from(fields.map((f) => f.kind)),
      Int32Array.from(fields.map((f) => f.column)),
    );
    if (fields.length > 0) {
      await streamRange(
      (chunk) => {
        // Checked before every chunk, so an older run never touches the new store.
        if (fieldsRun !== run) throw new StoppedRun();
        index.pushFields(chunk);
      },
        (bytesDone) => send({ type: "fieldsProgress", shard, run, bytesDone }),
      );
      index.finishFields();
    }
    send({
      type: "fieldsStored",
      shard,
      run,
      fieldBytes: index.fieldBytes(),
      wasmBytes: memory.buffer.byteLength,
      missing: Array.from(index.missingCounts()),
      storedKinds: Array.from(index.storedKinds()),
    });
  } catch (err) {
    if (err instanceof StoppedRun) return;
    const message = err instanceof Error ? err.message : String(err);
    send({ type: "fieldsFailed", shard, run, message });
  }
}

/**
 * Streams this shard's range into `take`, reporting bytes read to `progress`
 * every so often and at the end. Throws if the bytes read don't match the
 * range, which means the file changed.
 *
 * A stream measured faster than fixed 4 MB slices in Chrome and Edge (see
 * benchmarks/results). Its pieces are about 64 KB in Chrome and Firefox and
 * 512 KB in Safari's engine, so little memory is in flight.
 */
async function streamRange(
  take: (chunk: Uint8Array) => void,
  progress: (bytesDone: number) => void,
): Promise<void> {
  if (!state) throw new Error("This shard has not been given a file yet.");
  const { file, start, end } = state;
  const reader = file.slice(start, end).stream().getReader();
  let bytesDone = 0;
  let lastReport = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    take(value);
    bytesDone += value.length;
    const now = performance.now();
    if (now - lastReport > PROGRESS_EVERY_MS) {
      lastReport = now;
      progress(bytesDone);
    }
  }
  if (bytesDone !== end - start) {
    throw new Error(
      `Read ${bytesDone} of ${end - start} bytes. The file changed while it was being read; ` +
        "open it again.",
    );
  }
  progress(bytesDone);
}

/**
 * Reads `count` records from shard-local `localFrom` with one read and one
 * engine call. The read is sized from the average record length and doubles,
 * up to 16 MB, only if records are longer. Returns fewer if the shard ends or
 * the batch doesn't fit in 16 MB; the caller then asks for the rest.
 */
async function readRows(
  request: Extract<ShardRequest, { type: "rows" }>,
): Promise<{ text: string; truncated: boolean }[]> {
  if (!state) throw new Error("This shard has not been given a file yet.");
  const { index, file, format, end, averageRecordBytes } = state;
  const location = index.locate(request.localFrom);
  if (location.length < 2) return [];
  let offset = location[0]!;
  let skip = location[1]!;

  const wanted = Math.ceil((skip + request.count) * averageRecordBytes * 1.25);
  let windowBytes = Math.min(Math.max(wanted, MIN_WINDOW_BYTES), MAX_WINDOW_BYTES);
  for (;;) {
    const stop = Math.min(offset + windowBytes, end);
    const bytes = new Uint8Array(await file.slice(offset, stop).arrayBuffer());
    const reachedEnd = stop >= end;
    const atLimit = windowBytes >= MAX_WINDOW_BYTES;
    // At the size limit, accept a cut-off last record rather than read more.
    const spans = findRecords(bytes, skip, request.count, reachedEnd || atLimit, format);
    const enough = spans.length / 2 >= request.count;
    if (enough || reachedEnd || (atLimit && spans.length > 0)) {
      return decodeRows(bytes, spans, !reachedEnd);
    }
    if (atLimit) {
      // The records to skip fill the whole read.
      [offset, skip] = await stepPast(bytes, offset, skip, end);
    } else {
      windowBytes = Math.min(windowBytes * 2, MAX_WINDOW_BYTES);
    }
  }
}

/**
 * Steps over records to skip that fill the read `bytes` made at `offset`, or
 * scans for the end of one record longer than it. Returns the new offset and
 * the records still to skip, never passing `end`.
 */
async function stepPast(
  bytes: Uint8Array,
  offset: number,
  skip: number,
  end: number,
): Promise<[number, number]> {
  const { file, format } = state!;
  const whole = findRecords(bytes, 0, skip, false, format);
  const count = whole.length / 2;
  if (count > 0) {
    // The record's own line break is the first one at or after its end.
    const after = bytes.indexOf(10, whole[whole.length - 1]!) + 1;
    return [offset + after, skip - count];
  }
  // Carries the quote state from one read to the next.
  let inQuote = false;
  for (let at = offset; at < end; at += MAX_WINDOW_BYTES) {
    const part =
      at === offset
        ? bytes
        : new Uint8Array(await file.slice(at, Math.min(at + MAX_WINDOW_BYTES, end)).arrayBuffer());
    const found = nextRecordStart(part, inQuote, format);
    if (found >= 0) return [at + found, skip - 1];
    inQuote = found === -2;
  }
  return [end, 0];
}

/** Adds each row's stored fields, read in one engine call. */
function withFields(rows: Omit<ShardRow, "fields">[], localFrom: number): ShardRow[] {
  const cells = state?.index.cells(localFrom, rows.length) ?? [];
  const width = rows.length > 0 ? cells.length / rows.length : 0;
  return rows.map((row, i) => ({
    ...row,
    fields: cells.slice(i * width, (i + 1) * width) as (string | null)[],
  }));
}

/**
 * Decodes `[start, end, …]` spans. A record is truncated if over the display
 * limit, or if it reaches the end of `bytes` and `moreAfter`.
 */
function decodeRows(
  bytes: Uint8Array,
  spans: Uint32Array,
  moreAfter: boolean,
): { text: string; truncated: boolean }[] {
  const rows: { text: string; truncated: boolean }[] = [];
  for (let i = 0; i + 1 < spans.length; i += 2) {
    const start = spans[i]!;
    const end = spans[i + 1]!;
    const cutByRead = moreAfter && end === bytes.length;
    const decodeEnd = Math.min(end, start + MAX_DECODED_BYTES);
    let text = decoder.decode(bytes.subarray(start, decodeEnd));
    const tooLong = text.length > ROW_TEXT_LIMIT || decodeEnd < end;
    if (text.length > ROW_TEXT_LIMIT) text = text.slice(0, ROW_TEXT_LIMIT);
    rows.push({ text, truncated: tooLong || cutByRead });
  }
  return rows;
}
