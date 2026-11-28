/// <reference lib="webworker" />
/**
 * A shard worker: indexes one slice of the file and reads lines from it.
 * Each shard runs its own engine and shares no memory with other workers.
 * This is an adapter: reading bytes is done here, deciding where records are
 * is done by the engine.
 */
import { Shard, findRecords } from "../wasm/pkg/bytesift_wasm.js";
import { startEngine } from "./wasm";
import { ROW_TEXT_LIMIT, type ShardEvent, type ShardRequest } from "../protocol/messages";

/** Smallest read when fetching lines. */
const MIN_WINDOW_BYTES = 64 * 1024;
/**
 * Largest read when fetching lines. Stops one enormous line (a crafted file,
 * or one with no line breaks) from using unbounded memory. Lines longer than
 * this are shown cut short.
 */
const MAX_WINDOW_BYTES = 16 * 1024 * 1024;
/** Most bytes decoded per line: up to 4 bytes per character in UTF-8. */
const MAX_DECODED_BYTES = ROW_TEXT_LIMIT * 4;
/** How often indexing progress is reported, in milliseconds. */
const PROGRESS_EVERY_MS = 100;

/** This shard's state once `init` has arrived. */
interface ShardState {
  id: number;
  index: Shard;
  file: File;
  /** Byte just past the end of this shard's range. */
  end: number;
  averageRecordBytes: number;
}

let state: ShardState | null = null;
const decoder = new TextDecoder("utf-8", { fatal: false });

/** Sends `message` to the coordinator. */
const send = (message: ShardEvent) => postMessage(message);

/**
 * Handles one request from the coordinator. Any failure is reported back as an
 * `error` message carrying the request's id, so the coordinator never waits forever.
 */
onmessage = async (event: MessageEvent<ShardRequest>) => {
  const request = event.data;
  try {
    if (request.type === "init") {
      await indexRange(request);
    } else {
      send({ type: "rows", reqId: request.reqId, rows: await readRows(request) });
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

/**
 * Starts the engine and indexes this shard's whole range as one stream.
 * Reports progress while reading and an `indexed` summary at the end. Throws if
 * the bytes received don't match the range, which means the file changed.
 *
 * A stream was measured faster than reading fixed 4 MB slices in Chrome and
 * Edge (see benchmarks/results). The browser picks the piece sizes: about
 * 64 KB in Chrome and Firefox and 512 KB in Safari's engine, so memory in
 * flight stays small.
 */
async function indexRange(request: Extract<ShardRequest, { type: "init" }>): Promise<void> {
  const engine = await startEngine(request.module);
  const estimatedRecords = Math.ceil((request.end - request.start) / request.averageRecordBytes);
  const index = new Shard(request.start, estimatedRecords);
  state = {
    id: request.shard,
    index,
    file: request.file,
    end: request.end,
    averageRecordBytes: request.averageRecordBytes,
  };

  const expected = request.end - request.start;
  const reader = request.file.slice(request.start, request.end).stream().getReader();
  let bytesDone = 0;
  let lastReport = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    index.push(value);
    bytesDone += value.length;
    const now = performance.now();
    if (now - lastReport > PROGRESS_EVERY_MS) {
      lastReport = now;
      send({ type: "progress", shard: request.shard, bytesDone });
    }
  }
  if (bytesDone !== expected) {
    throw new Error(
      `Read ${bytesDone} of ${expected} bytes. The file changed while it was being read; ` +
        "open it again.",
    );
  }
  send({ type: "progress", shard: request.shard, bytesDone });
  index.finish();
  send({
    type: "indexed",
    shard: request.shard,
    records: index.recordCount(),
    indexBytes: index.indexBytes(),
    wasmBytes: engine.memory.buffer.byteLength,
  });
}

/**
 * Reads `count` consecutive lines starting at shard-local line `localFrom`.
 *
 * Lines are stored back to back, so one read from the nearest saved position
 * and one engine call cover the whole batch. The read is sized from the average
 * line length and doubles only if the lines turn out longer. Returns fewer
 * lines if the shard ends first.
 */
async function readRows(
  request: Extract<ShardRequest, { type: "rows" }>,
): Promise<{ text: string; truncated: boolean }[]> {
  if (!state) throw new Error("This shard has not been given a file yet.");
  const { index, file, end, averageRecordBytes } = state;
  const location = index.locate(request.localFrom);
  if (location.length < 2) return [];
  const offset = location[0]!;
  const skip = location[1]!;

  const wanted = Math.ceil((skip + request.count) * averageRecordBytes * 1.25);
  let windowBytes = Math.min(Math.max(wanted, MIN_WINDOW_BYTES), MAX_WINDOW_BYTES);
  for (;;) {
    const stop = Math.min(offset + windowBytes, end);
    const bytes = new Uint8Array(await file.slice(offset, stop).arrayBuffer());
    const reachedEnd = stop >= end;
    const atLimit = windowBytes >= MAX_WINDOW_BYTES;
    // At the size limit, accept a cut-off last line rather than read more.
    const spans = findRecords(bytes, skip, request.count, reachedEnd || atLimit);
    if (spans.length / 2 >= request.count || reachedEnd || atLimit) {
      return decodeRows(bytes, spans, !reachedEnd);
    }
    windowBytes = Math.min(windowBytes * 2, MAX_WINDOW_BYTES);
  }
}

/**
 * Turns `[start, end, …]` positions in `bytes` into display text.
 * A line is marked truncated if it is longer than the display limit, or if it
 * runs to the end of `bytes` while more of the file follows (`moreAfter`).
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
