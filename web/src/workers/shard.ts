/// <reference lib="webworker" />
/**
 * Shard worker: owns one contiguous byte range of whole records, with its own
 * WASM instance. Shares no memory with any other worker (decision D1).
 */
import { Shard, nthRecord } from "../wasm/pkg/bytesift_wasm.js";
import { instantiate } from "./wasm";
import {
  ROW_TEXT_LIMIT,
  type ShardEvent,
  type ShardRequest,
} from "../protocol/messages";

/** Read size per chunk. 8 shards x 4 MB keeps read buffers at 32 MB total. */
const CHUNK = 4 * 1024 * 1024;
/** First window when fetching a row; grows x4 until the record fits. */
const ROW_WINDOW = 64 * 1024;

let shard: Shard | null = null;
let file: File | null = null;
let rangeEnd = 0;
let shardId = -1;
let memory: WebAssembly.Memory | null = null;
const decoder = new TextDecoder("utf-8", { fatal: false });

/** One cached window, so consecutive rows from one checkpoint cost one read. */
let cache: { off: number; bytes: Uint8Array } | null = null;

const send = (msg: ShardEvent) => postMessage(msg);

onmessage = async (e: MessageEvent<ShardRequest>) => {
  const msg = e.data;
  try {
    if (msg.type === "init") await indexRange(msg);
    else if (msg.type === "rows") await fetchRows(msg.reqId, msg.localFrom, msg.count);
  } catch (err) {
    send({
      type: "error",
      shard: shardId,
      reqId: msg.type === "rows" ? msg.reqId : undefined,
      message: err instanceof Error ? err.message : String(err),
    });
  }
};

async function indexRange(msg: Extract<ShardRequest, { type: "init" }>) {
  const exports = await instantiate(msg.module);
  memory = exports.memory;
  shardId = msg.shard;
  file = msg.file;
  rangeEnd = msg.end;
  shard = new Shard(msg.start, msg.estimatedRecords);

  let lastReport = 0;
  for (let pos = msg.start; pos < msg.end; pos += CHUNK) {
    const stop = Math.min(pos + CHUNK, msg.end);
    const bytes = new Uint8Array(await file.slice(pos, stop).arrayBuffer());
    shard.push(bytes);
    const now = performance.now();
    if (now - lastReport > 100 || stop === msg.end) {
      lastReport = now;
      send({ type: "progress", shard: shardId, bytesDone: stop - msg.start });
    }
  }
  shard.finish();
  send({
    type: "indexed",
    shard: shardId,
    records: shard.recordCount(),
    indexBytes: shard.indexBytes(),
    wasmBytes: memory.buffer.byteLength,
  });
}

async function readWindow(off: number, minLen: number): Promise<Uint8Array> {
  if (cache && cache.off === off && (cache.bytes.length >= minLen || off + cache.bytes.length >= rangeEnd)) {
    return cache.bytes;
  }
  const stop = Math.min(off + minLen, rangeEnd);
  const bytes = new Uint8Array(await file!.slice(off, stop).arrayBuffer());
  cache = { off, bytes };
  return bytes;
}

async function recordAt(localRow: number): Promise<Uint8Array | null> {
  const loc = shard!.locate(localRow);
  if (loc.length === 0) return null;
  const off = loc[0]!;
  const skip = loc[1]!;
  for (let len = ROW_WINDOW; ; len *= 4) {
    const buf = await readWindow(off, len);
    const atEof = off + buf.length >= rangeEnd;
    const rec = nthRecord(buf, skip, atEof);
    if (rec) return rec;
    if (atEof) return null;
  }
}

async function fetchRows(reqId: number, localFrom: number, count: number) {
  if (!shard) throw new Error("shard not initialized");
  const rows: { text: string; truncated: boolean }[] = [];
  for (let r = localFrom; r < localFrom + count; r++) {
    const rec = await recordAt(r);
    if (!rec) break;
    // Decode at most ~4 bytes per character of the limit; cut the string after.
    const head = rec.length > ROW_TEXT_LIMIT * 4 ? rec.subarray(0, ROW_TEXT_LIMIT * 4) : rec;
    let text = decoder.decode(head);
    const truncated = text.length > ROW_TEXT_LIMIT || head.length < rec.length;
    if (text.length > ROW_TEXT_LIMIT) text = text.slice(0, ROW_TEXT_LIMIT);
    rows.push({ text, truncated });
  }
  send({ type: "rows", reqId, rows });
}
