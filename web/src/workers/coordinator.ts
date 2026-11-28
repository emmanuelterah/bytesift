/// <reference lib="webworker" />
/**
 * Coordinator worker: owns the File, gunzips into OPFS when needed, sniffs
 * the format, plans shard ranges, spawns shard workers and routes requests.
 * It is the only component that sees the whole file.
 */
import { firstRecordStart, isGzip, sniffFormat } from "../wasm/pkg/bytesift_wasm.js";
import { compileModule, instantiate } from "./wasm";
import type {
  Format,
  OpenedInfo,
  RowView,
  ShardEvent,
  ShardRequest,
  UiEvent,
  UiRequest,
} from "../protocol/messages";
import { MAX_ROWS_PER_REQUEST } from "../protocol/messages";

const MAX_SHARDS = 8;
/** Below this size one shard is faster than paying for N worker startups. */
const SINGLE_SHARD_BELOW = 32 * 1024 * 1024;
const SNIFF_BYTES = 1024 * 1024;
const SNAP_WINDOW = 64 * 1024;

interface ShardHandle {
  worker: Worker;
  start: number;
  end: number;
  records: number;
  /** Global row number of this shard's first record. */
  firstRow: number;
}

const modulePromise = compileModule().then(async (m) => {
  await instantiate(m); // coordinator's own instance: sniffing, snapping (and the query parser in M3)
  return m;
});

let shards: ShardHandle[] = [];
let nextShardReq = 1;
const pendingShardReqs = new Map<number, (rows: { text: string; truncated: boolean }[]) => void>();

const send = (msg: UiEvent) => postMessage(msg);

onmessage = async (e: MessageEvent<UiRequest>) => {
  const msg = e.data;
  try {
    switch (msg.type) {
      case "open":
        send({ type: "opened", id: msg.id, info: await open(msg.file) });
        break;
      case "rows":
        send({ type: "rows", id: msg.id, from: msg.from, rows: await rows(msg.from, msg.count) });
        break;
      case "close":
        closeShards();
        break;
    }
  } catch (err) {
    send({ type: "error", id: msg.id, message: err instanceof Error ? err.message : String(err) });
  }
};

// ---------------------------------------------------------------- open

async function open(original: File): Promise<OpenedInfo> {
  closeShards();
  const module = await modulePromise;

  const head = new Uint8Array(await original.slice(0, 2).arrayBuffer());
  const gz = isGzip(head);
  const file = gz ? await gunzipToOpfs(original) : original;

  const sample = new Uint8Array(await file.slice(0, SNIFF_BYTES).arrayBuffer());
  const format = sniffFormat(sample) as Format;
  const avgRecord = estimateAvgRecord(sample);

  // CSV with quoted newlines needs the quote-aware adapter (M2); until then a
  // CSV file is indexed by newlines in a single shard so nothing is mis-split
  // at a shard boundary.
  const wanted =
    format === "csv" || file.size < SINGLE_SHARD_BELOW
      ? 1
      : Math.min(navigator.hardwareConcurrency || 4, MAX_SHARDS);
  const bounds = await planShards(file, wanted);

  const t0 = performance.now();
  const results = await indexAll(module, file, bounds, avgRecord);
  const indexMs = performance.now() - t0;

  let firstRow = 0;
  for (const s of shards) {
    s.firstRow = firstRow;
    firstRow += s.records;
  }
  return {
    name: original.name,
    size: file.size,
    compressedSize: gz ? original.size : undefined,
    format,
    rows: firstRow,
    shards: shards.length,
    indexMs,
    indexBytes: results.reduce((a, r) => a + r.indexBytes, 0),
    wasmBytes: results.reduce((a, r) => a + r.wasmBytes, 0),
  };
}

function estimateAvgRecord(sample: Uint8Array): number {
  let newlines = 0;
  for (let i = 0; i < sample.length; i++) if (sample[i] === 10) newlines++;
  return newlines > 0 ? sample.length / newlines : 256;
}

/** Split [0, size) into `n` ranges whose starts sit on record boundaries. */
async function planShards(file: File, n: number): Promise<[number, number][]> {
  const starts = [0];
  for (let k = 1; k < n; k++) {
    const nominal = Math.floor((file.size * k) / n);
    const snapped = await snapForward(file, nominal);
    if (snapped !== null && snapped > starts[starts.length - 1]! && snapped < file.size) {
      starts.push(snapped);
    }
  }
  return starts.map((s, i) => [s, starts[i + 1] ?? file.size]);
}

/** First record start at or after `nominal`, or null if none before EOF. */
async function snapForward(file: File, nominal: number): Promise<number | null> {
  let from = nominal - 1; // window starts one byte early (see first_record_start)
  while (from < file.size) {
    const win = new Uint8Array(await file.slice(from, from + SNAP_WINDOW).arrayBuffer());
    const off = firstRecordStart(win, false);
    if (off >= 0) return from + off;
    from += SNAP_WINDOW;
  }
  return null;
}

async function indexAll(
  module: WebAssembly.Module,
  file: File,
  bounds: [number, number][],
  avgRecord: number,
) {
  const done = new Array<number>(bounds.length).fill(0);
  const t0 = performance.now();
  let lastReport = 0;

  return Promise.all(
    bounds.map(
      ([start, end], i) =>
        new Promise<{ indexBytes: number; wasmBytes: number }>((resolve, reject) => {
          const worker = new Worker(new URL("./shard.ts", import.meta.url), { type: "module" });
          const handle: ShardHandle = { worker, start, end, records: 0, firstRow: 0 };
          shards[i] = handle;
          worker.onmessage = (e: MessageEvent<ShardEvent>) => {
            const m = e.data;
            if (m.type === "progress") {
              done[i] = m.bytesDone;
              const now = performance.now();
              if (now - lastReport > 250) {
                lastReport = now;
                const total = done.reduce((a, b) => a + b, 0);
                send({
                  type: "progress",
                  phase: "index",
                  bytesDone: total,
                  bytesTotal: file.size,
                  mbPerSec: total / 1048576 / ((now - t0) / 1000),
                });
              }
            } else if (m.type === "indexed") {
              handle.records = m.records;
              resolve({ indexBytes: m.indexBytes, wasmBytes: m.wasmBytes });
            } else if (m.type === "rows") {
              pendingShardReqs.get(m.reqId)?.(m.rows);
              pendingShardReqs.delete(m.reqId);
            } else if (m.type === "error") {
              if (m.reqId !== undefined) {
                // A failed row fetch returns what it has rather than hanging the UI.
                pendingShardReqs.get(m.reqId)?.([]);
                pendingShardReqs.delete(m.reqId);
              } else {
                reject(new Error(`shard ${m.shard}: ${m.message}`));
              }
            }
          };
          worker.onerror = (ev) => reject(new Error(`shard ${i} failed: ${ev.message}`));
          const init: ShardRequest = {
            type: "init",
            shard: i,
            module,
            file,
            start,
            end,
            estimatedRecords: Math.ceil((end - start) / avgRecord),
          };
          worker.postMessage(init);
        }),
    ),
  );
}

function closeShards() {
  for (const s of shards) s.worker.terminate();
  shards = [];
  pendingShardReqs.clear();
}

// ---------------------------------------------------------------- rows

function shardForRow(row: number): number {
  let lo = 0;
  let hi = shards.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (shards[mid]!.firstRow <= row) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function askShard(i: number, localFrom: number, count: number) {
  return new Promise<{ text: string; truncated: boolean }[]>((resolve) => {
    const reqId = nextShardReq++;
    pendingShardReqs.set(reqId, resolve);
    const req: ShardRequest = { type: "rows", reqId, localFrom, count };
    shards[i]!.worker.postMessage(req);
  });
}

async function rows(from: number, count: number): Promise<RowView[]> {
  if (shards.length === 0) return [];
  const total = shards[shards.length - 1]!.firstRow + shards[shards.length - 1]!.records;
  count = Math.min(count, MAX_ROWS_PER_REQUEST, Math.max(0, total - from));
  const out: RowView[] = [];
  let row = from;
  while (out.length < count) {
    const i = shardForRow(row);
    const s = shards[i]!;
    const local = row - s.firstRow;
    const n = Math.min(count - out.length, s.records - local);
    const got = await askShard(i, local, n);
    got.forEach((r, k) => out.push({ row: row + k, ...r }));
    if (got.length < n) break; // shard could not produce more
    row += n;
  }
  return out;
}

// ---------------------------------------------------------------- gzip -> OPFS

/**
 * Decompress once into the origin-private file system and return the copy
 * as a File, which can then be sliced like any other. Keyed by name, size and
 * lastModified so reopening the same .gz skips the work.
 */
async function gunzipToOpfs(gz: File): Promise<File> {
  const root = await navigator.storage.getDirectory();
  const key = `gunzip-${gz.size}-${gz.lastModified}-${gz.name.replace(/[^\w.-]/g, "_")}`;

  try {
    await root.getFileHandle(`${key}.done`);
    return await (await root.getFileHandle(key)).getFile();
  } catch {
    /* not cached yet */
  }

  const { usage = 0, quota = Infinity } = await navigator.storage.estimate();
  if (quota - usage < gz.size) {
    throw new Error(
      `Not enough browser storage to decompress ${gz.name}: ` +
        `${((quota - usage) / 1048576).toFixed(0)} MB free, ` +
        `at least ${(gz.size / 1048576).toFixed(0)} MB needed.`,
    );
  }

  const handle = await root.getFileHandle(key, { create: true });
  const access = await handle.createSyncAccessHandle();
  try {
    access.truncate(0);
    const reader = gz.stream().pipeThrough(new DecompressionStream("gzip")).getReader();
    const t0 = performance.now();
    let at = 0;
    let lastReport = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      access.write(value, { at });
      at += value.byteLength;
      const now = performance.now();
      if (now - lastReport > 250) {
        lastReport = now;
        send({
          type: "progress",
          phase: "decompress",
          bytesDone: at,
          bytesTotal: 0, // unknown until done
          mbPerSec: at / 1048576 / ((now - t0) / 1000),
        });
      }
    }
    access.flush();
  } catch (err) {
    access.close();
    await root.removeEntry(key).catch(() => {});
    throw err;
  }
  access.close();
  await root.getFileHandle(`${key}.done`, { create: true });
  return handle.getFile();
}
