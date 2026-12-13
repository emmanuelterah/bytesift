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
    } else if (request.type === "search") {
      await runSearch(request);
    } else if (request.type === "count") {
      await runCount(request);
    } else if (request.type === "stopSearch") {
      jobRun = 0;
      state?.index.stopSearch();
      state?.index.keepSearches(Uint32Array.from(request.keep));
    } else if (request.type === "timeRange") {
      const range = state!.index.timeRange(request.timestamp, request.header ?? undefined);
      send({ type: "timeRange", reqId: request.reqId, range: Array.from(range) });
    } else if (request.type === "timeSummary") {
      const values = state!.index.timeSummary(request.timestamp, request.header ?? undefined);
      send({ type: "timeSummary", reqId: request.reqId, values: Array.from(values) });
    } else if (request.type === "save") {
      const bytes = state!.index.save();
      postMessage({ type: "saved", reqId: request.reqId, bytes } satisfies ShardEvent, [
        bytes.buffer,
      ]);
    } else if (request.type === "matchBits") {
      const bits = state!.index.matchBits(request.run);
      postMessage({ type: "matchBits", reqId: request.reqId, bits } satisfies ShardEvent, [
        bits.buffer,
      ]);
    } else if (request.type === "rowTimes") {
      const { timestamp, header, localFrom, count } = request;
      const times = state!.index.rowTimes(timestamp, header ?? undefined, localFrom, count);
      postMessage({ type: "rowTimes", reqId: request.reqId, times } satisfies ShardEvent, [
        times.buffer,
      ]);
    } else if (request.type === "histogram") {
      const { timestamp, header, search, start, width, count } = request;
      const values = state!.index.histogram(
        timestamp,
        header ?? undefined,
        search,
        start,
        width,
        count,
      );
      send({ type: "histogram", reqId: request.reqId, values: Array.from(values) });
    } else if (request.search !== undefined) {
      send({ type: "rows", reqId: request.reqId, ...(await readMatches(request, request.search)) });
    } else {
      const rows = await readRows(request);
      const localRows = rows.map((_, i) => request.localFrom + i);
      send({
        type: "rows",
        reqId: request.reqId,
        rows: withFields(rows, request.localFrom),
        localRows,
      });
    }
  } catch (err) {
    send({
      type: "error",
      shard: state?.id ?? -1,
      reqId: "reqId" in request ? request.reqId : undefined,
      message: err instanceof Error ? err.message : String(err),
    });
  }
};

/** The first pass: indexes the whole range, so rows can be shown. */
async function indexRange(request: Extract<ShardRequest, { type: "init" }>): Promise<void> {
  const engine = await startEngine(request.module);
  if (request.saved) {
    restore(request, engine.memory);
    return;
  }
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

/**
 * Restores a saved shard instead of reading the slice, and reports it as
 * indexed with its fields stored. Throws if the saved bytes don't check out.
 */
function restore(request: Extract<ShardRequest, { type: "init" }>, memory: WebAssembly.Memory) {
  const index = Shard.restore(new Uint8Array(request.saved!), request.format);
  state = {
    id: request.shard,
    index,
    memory,
    file: request.file,
    format: request.format,
    start: request.start,
    end: request.end,
    averageRecordBytes: request.averageRecordBytes,
  };
  send({
    type: "indexed",
    shard: request.shard,
    records: index.recordCount(),
    indexBytes: index.indexBytes(),
    wasmBytes: memory.buffer.byteLength,
    quotes: index.quoteCount(),
    restored: {
      fieldBytes: index.fieldBytes(),
      missing: Array.from(index.missingCounts()),
      storedKinds: Array.from(index.storedKinds()),
    },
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
 * The newest search or count run; an older one stops at its next read. A
 * search and a count never run at once: the engine holds one at a time.
 */
let jobRun = 0;

/**
 * Runs a search: the engine answers what it can from memory and names the
 * stretches of the range still to read, which are read and checked one by
 * one. Row requests are answered between reads. Stretches over 16 MB are
 * streamed instead of read whole. Failures are reported as `searchFailed`.
 */
async function runSearch(request: Extract<ShardRequest, { type: "search" }>): Promise<void> {
  if (!state) throw new Error("This shard has not been given a file yet.");
  const { id: shard, index } = state;
  const { run } = request;
  jobRun = run;
  const current = () => jobRun === run;
  try {
    const reads = index.startSearch(
      run,
      request.standard,
      request.header ?? undefined,
      request.timestamp ?? undefined,
      request.within ?? undefined,
    );
    const bytesRead = await readStretches(run, reads, current, (bytesDone, bytesTotal) =>
      send({ type: "searchProgress", shard, run, bytesDone, bytesTotal }),
    );
    if (bytesRead === null) return;
    const [matches, certain, checked] = index.finishSearch(run, Uint32Array.from(request.keep));
    send({
      type: "searchDone",
      shard,
      run,
      matches: matches!,
      certain: certain!,
      checked: checked!,
      bytesRead,
    });
  } catch (err) {
    // A newer search replaced this one; the engine has already moved on.
    if (!current()) return;
    const message = err instanceof Error ? err.message : String(err);
    send({ type: "searchFailed", shard, run, message });
  }
}

/**
 * Counts a field's values: the engine counts what it can from the kept
 * fields and names the stretches still to read, which are read as for a
 * search. Failures are reported as `countFailed`.
 */
async function runCount(request: Extract<ShardRequest, { type: "count" }>): Promise<void> {
  if (!state) throw new Error("This shard has not been given a file yet.");
  const { id: shard, index } = state;
  const { run } = request;
  jobRun = run;
  const current = () => jobRun === run;
  try {
    const reads = index.startCount(
      run,
      request.field,
      request.header ?? undefined,
      request.timestamp ?? undefined,
      request.search ?? undefined,
    );
    const bytesRead = await readStretches(run, reads, current, (bytesDone, bytesTotal) =>
      send({ type: "countProgress", shard, run, bytesDone, bytesTotal }),
    );
    if (bytesRead === null) return;
    const found = index.finishCount(run);
    try {
      send({
        type: "countDone",
        shard,
        run,
        texts: found.texts(),
        textCounts: Array.from(found.textCounts()),
        numbers: Array.from(found.numbers()),
        numberCounts: Array.from(found.numberCounts()),
        totals: Array.from(found.totals()),
        bytesRead,
      });
    } finally {
      found.free();
    }
  } catch (err) {
    if (!current()) return;
    const message = err instanceof Error ? err.message : String(err);
    send({ type: "countFailed", shard, run, message });
  }
}

/**
 * Reads the stretches `reads` (`[start, end, firstRow, …]`) for job `run`,
 * passing each to the engine, and reports `progress` every so often.
 * Returns the bytes read, or null if a newer job replaced this one.
 */
async function readStretches(
  run: number,
  reads: Float64Array,
  current: () => boolean,
  progress: (bytesDone: number, bytesTotal: number) => void,
): Promise<number | null> {
  const { index, file } = state!;
  let bytesTotal = 0;
  for (let i = 0; i + 2 < reads.length; i += 3) bytesTotal += reads[i + 1]! - reads[i]!;
  let bytesDone = 0;
  let lastReport = 0;
  for (let i = 0; i + 2 < reads.length; i += 3) {
    const [start, end, firstRow] = [reads[i]!, reads[i + 1]!, reads[i + 2]!];
    if (end - start > MAX_WINDOW_BYTES) {
      await streamStretch(run, start, end, firstRow, current);
    } else {
      const bytes = new Uint8Array(await file.slice(start, end).arrayBuffer());
      if (!current()) return null;
      if (bytes.length !== end - start) throw new Error(FILE_CHANGED);
      index.checkRead(run, bytes, firstRow);
    }
    if (!current()) return null;
    bytesDone += end - start;
    const now = performance.now();
    if (now - lastReport > PROGRESS_EVERY_MS) {
      lastReport = now;
      progress(bytesDone, bytesTotal);
    }
  }
  return bytesDone;
}

const FILE_CHANGED = "The file changed while it was being read; open it again.";

/** Streams `[start, end)` through the engine's check, record by record. */
async function streamStretch(
  run: number,
  start: number,
  end: number,
  firstRow: number,
  current: () => boolean,
): Promise<void> {
  const { index, file } = state!;
  index.streamStart(run, start, firstRow);
  const reader = file.slice(start, end).stream().getReader();
  let read = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!current()) {
      await reader.cancel();
      return;
    }
    index.streamPush(run, value);
    read += value.length;
  }
  if (read !== end - start) throw new Error(FILE_CHANGED);
  index.streamFinish(run);
}

/**
 * Up to `count` matches of finished search `run` from its `localFrom`th, with
 * each one's shard-local row. Matches close together are read together, so a
 * page costs a few reads at most. A stretch too long to read whole is read a
 * record at a time, as rows are.
 */
async function readMatches(
  request: Extract<ShardRequest, { type: "rows" }>,
  run: number,
): Promise<{ rows: ShardRow[]; localRows: number[] }> {
  if (!state) throw new Error("This shard has not been given a file yet.");
  const { index, file } = state;
  const wanted = index.matchRows(run, request.localFrom, request.count);
  if (wanted.length === 0) return { rows: [], localRows: [] };
  const found = new Map<number, { text: string; truncated: boolean }>();
  const reads = index.readsForRows(wanted);
  for (let i = 0; i + 2 < reads.length; i += 3) {
    const [start, end, firstRow] = [reads[i]!, reads[i + 1]!, reads[i + 2]!];
    if (end - start > MAX_WINDOW_BYTES) {
      for (const row of wanted) {
        if (row < firstRow || found.has(row)) continue;
        const one = await readRows({ type: "rows", reqId: 0, localFrom: row, count: 1 });
        if (one[0]) found.set(row, one[0]);
      }
      continue;
    }
    const bytes = new Uint8Array(await file.slice(start, end).arrayBuffer());
    const picked = index.pickRecords(bytes, firstRow, wanted);
    for (let p = 0; p + 2 < picked.length; p += 3) {
      const spans = Uint32Array.of(picked[p + 1]!, picked[p + 2]!);
      found.set(picked[p]!, decodeRows(bytes, spans, false)[0]!);
    }
  }
  const localRows = Array.from(wanted).filter((row) => found.has(row));
  const cells = index.cellsOf(Uint32Array.from(localRows));
  const width = localRows.length > 0 ? cells.length / localRows.length : 0;
  const rows = localRows.map((row, i) => ({
    ...found.get(row)!,
    fields: cells.slice(i * width, (i + 1) * width) as (string | null)[],
  }));
  return { rows, localRows };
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
