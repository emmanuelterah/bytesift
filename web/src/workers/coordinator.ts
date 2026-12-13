/// <reference lib="webworker" />
/**
 * The coordinator worker, the only part that sees whole files: unpacks gzip
 * into private storage, detects each file's format, splits it on record
 * boundaries, runs one shard per slice and routes row requests. With several
 * files open, it shares the shards out between them and places their lines
 * in one order by time.
 */
import {
  checkSearch,
  histogramBuckets,
  searchNarrows,
  surveyFields,
  Merger,
  type LineOrder,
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
  KEPT_SEARCHES,
  MAX_ROWS_PER_REQUEST,
  SHOWN_VALUES,
  type CountedValue,
  type FieldCounts,
  type SearchResult,
  type HistogramView,
  type Candidate,
  type FieldSpec,
  type Format,
  MAX_FILES,
  MAX_KEPT_FIELDS,
  type FieldsReady,
  type OpenedFile,
  type OpenedInfo,
  type Placement,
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

/** Rows from a shard, with each one's shard-local row. */
interface ShardRows {
  rows: ShardRow[];
  localRows: number[];
}

/** A shard's reply to a request with a `reqId`. */
type ShardReply = Extract<
  ShardEvent,
  { type: "rows" | "timeRange" | "histogram" | "timeSummary" | "rowTimes" }
>;

/** A request awaiting a shard's reply. */
interface PendingReply {
  resolve: (reply: ShardReply) => void;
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
  pending: Map<number, PendingReply>;
  /** Receives this shard's second-pass messages, once they are asked for. */
  onFields?: (message: FieldsMessage) => void;
  /** Receives this shard's search messages, once a search is asked for. */
  onSearch?: (message: SearchMessage) => void;
  /** Receives this shard's count messages, once a count is asked for. */
  onCount?: (message: CountMessage) => void;
}

/** A shard's messages about a count. */
type CountMessage = Extract<ShardEvent, { type: "countProgress" | "countDone" | "countFailed" }>;

/** A shard's messages about a search. */
type SearchMessage = Extract<
  ShardEvent,
  { type: "searchProgress" | "searchDone" | "searchFailed" }
>;

/** A finished search, kept for reuse, narrowing and paging. */
interface KeptSearch {
  run: number;
  standard: string;
  /** Matches per shard, in file order. */
  matches: number[];
  result: SearchResult;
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
  format: Format;
  /** A CSV file's header record. */
  header: string | null;
  /** The field `@ts` stands for: the timestamp the automatic choice picks. */
  timestamp: string | null;
  /** The field run whose values every shard has stored; 0 until then. */
  fieldsStored: number;
  /** The kept timestamp's first and last time, for a field run. */
  timeRange: { run: number; range: [number, number] | null } | null;
  /** The search whose messages are passed on; 0 if none. */
  searchRun: number;
  /** Finished searches, oldest first, at most {@link KEPT_SEARCHES}. */
  searches: KeptSearch[];
  /** The count whose messages are passed on; 0 if none. */
  countRun: number;
  /** Indexes into `candidates` of the fields last asked to be stored, in stored order. */
  kept: number[];
  /** The file's own details, as reported to the page. */
  info: OpenedInfo;
  /** The fields of run `fieldsStored`, once stored. */
  stored: FieldsReady | null;
}

/**
 * Several files open together, shown as one list in time order. Each file is
 * a {@link Session} of its own; this holds what spans them.
 */
interface FileSet {
  files: Session[];
  /** Which file's line is at each place in the list. */
  order: LineOrder;
  /** Per file, for each column shown, its place among the file's stored fields, or -1. */
  columnsOf: number[][];
  /** The page's view of the set. */
  info: OpenedInfo;
  /** The columns, once each file's fields are stored. */
  ready: FieldsReady;
}

/** The one file open, or null with none open or several. */
let session: Session | null = null;
/** The files open, when there are several. */
let fileSet: FileSet | null = null;
/** Bumped by every open and close, so superseded work can tell. */
let openGeneration = 0;
/** Said when search, the timeline or counts are asked of several files. */
const SEVERAL_FILES =
  "Several files can't be searched or counted together yet; that comes next. " +
  "Open one file to search it.";

/** Throws {@link SEVERAL_FILES} if several files are open. */
function refuseSeveral(): void {
  if (fileSet) throw new Error(SEVERAL_FILES);
}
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
      const info = await openFiles(request.files, request.add === true);
      send({ type: "opened", id: request.id, info });
      latestOpenId = request.id;
      if (fileSet) {
        // Several files' fields are stored before they open, to place their lines.
        const run = ++lastFieldsRun;
        send({ type: "fieldsReady", openId: request.id, run, ready: fileSet.ready });
      } else if (info.kept.length > 0) {
        storeFields(request.id, info.kept);
      }
    } else if (request.type === "setFields") {
      refuseSeveral();
      const started = storeFields(latestOpenId, request.kept);
      send({ type: "fieldsStarted", id: request.id, ...started });
    } else if (request.type === "rows") {
      const rows =
        request.search === undefined
          ? await readRows(request.from, request.count)
          : await readMatches(request.search, request.from, request.count);
      send({ type: "rows", id: request.id, from: request.from, rows });
    } else if (request.type === "search") {
      search(request.id, request.text);
    } else if (request.type === "histogram") {
      const reply = await histogramOf(request.buckets, request.search);
      send({ type: "histogram", id: request.id, ...reply });
    } else if (request.type === "count") {
      count(request.id, request.field, request.search);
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
 * Opens `files`, replacing whatever is open, or with `add`, adding them to the
 * files already open. One file opens as it always has: its lines show at once
 * and its fields fill in after. Several files are indexed together, sharing
 * the shards by size, then their fields are stored and their lines placed in
 * time order before they show. Throws {@link SupersededError} if another open
 * starts first, or if more than {@link MAX_FILES} would be open.
 */
async function openFiles(files: File[], add: boolean): Promise<OpenedInfo> {
  const kept = add ? (fileSet?.files ?? (session ? [session] : [])) : [];
  if (files.length === 0) throw new Error("No file was chosen.");
  if (kept.length + files.length > MAX_FILES) {
    throw new Error(`At most ${MAX_FILES} files can be open at once.`);
  }
  // Files added to keep their shards; everything else stops.
  closeSession(new Set(kept));
  for (const file of kept) pendingSessions.add(file);
  const generation = openGeneration;
  const stillCurrent = () => {
    if (openGeneration !== generation) throw new SupersededError();
  };
  const several = kept.length + files.length > 1;
  const sizes = files.map((f) => f.size);
  const shares = shardShares(sizes, sizes.reduce((sum, n) => sum + n, 0));
  const indexing = progressReporter("index", sizes.reduce((sum, n) => sum + n, 0));
  const opened = await Promise.all(
    files.map((file, i) => openOne(file, shares[i]!, (bytes) => indexing(i, bytes), stillCurrent)),
  );
  stillCurrent();
  if (!several) {
    pendingSessions.clear();
    session = opened[0]!;
    return session.info;
  }
  const set = await openSet([...kept, ...opened], stillCurrent);
  stillCurrent();
  pendingSessions.clear();
  fileSet = set;
  return set.info;
}

/**
 * How many shards each file gets: one per core in all (at most eight), by
 * size, at least one each, and one for a file too small to be worth more.
 */
function shardShares(sizes: number[], total: number): number[] {
  const cores = Math.min(navigator.hardwareConcurrency || 4, MAX_SHARDS);
  return sizes.map((size) =>
    size < SINGLE_SHARD_BELOW_BYTES
      ? 1
      : Math.max(1, Math.round((cores * size) / Math.max(total, 1))),
  );
}

/**
 * Reports one phase's progress over `bytesTotal`, from parts that each report
 * their own bytes done, at most every {@link PROGRESS_EVERY_MS}.
 */
function progressReporter(
  phase: "index" | "place",
  bytesTotal: number,
): (part: number, bytesDone: number) => void {
  const done = new Map<number, number>();
  const started = performance.now();
  let lastReport = 0;
  return (part, bytesDone) => {
    done.set(part, bytesDone);
    const now = performance.now();
    if (now - lastReport < PROGRESS_EVERY_MS) return;
    lastReport = now;
    const sum = [...done.values()].reduce((total, b) => total + b, 0);
    const seconds = Math.max((now - started) / 1000, 1e-3);
    const mbPerSec = sum / 1048576 / seconds;
    send({ type: "progress", phase, bytesDone: sum, bytesTotal, mbPerSec });
  };
}

/**
 * Opens `original` and indexes it with about `wantedShards` shards, reporting
 * the bytes indexed to `report`. `stillCurrent` throws once another open
 * starts.
 */
async function openOne(
  original: File,
  wantedShards: number,
  report: (bytesDone: number) => void,
  stillCurrent: () => void,
): Promise<Session> {
  const mine: Session = {
    shards: [],
    workers: new Set(),
    ready: false,
    candidates: [],
    fieldsRun: 0,
    bytes: 0,
    format: "text",
    header: null,
    timestamp: null,
    fieldsStored: 0,
    timeRange: null,
    searchRun: 0,
    searches: [],
    countRun: 0,
    kept: [],
    info: undefined as unknown as OpenedInfo,
    stored: null,
  };
  pendingSessions.add(mine);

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
  const shardsWanted = file.size < SINGLE_SHARD_BELOW_BYTES ? 1 : wantedShards;
  const slices = await planSlices(file, dataStart, shardsWanted, format);
  stillCurrent();

  const started = performance.now();
  const averageBytes = averageRecordBytes(sample);
  const index = (todo: Slice[]) =>
    indexSlices(mine, module, file, todo, { averageBytes, format, report });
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
  mine.format = format;
  mine.header = header ?? null;
  mine.timestamp = candidates[kept.find((k) => candidates[k]?.kind === 0) ?? -1]?.name ?? null;
  mine.kept = kept;
  const info: OpenedInfo = {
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
    files: [],
  };
  info.files = [fileDetails(mine, info, { kind: "merged" })];
  mine.info = info;
  return mine;
}

/** One file's details for the page's file list. */
function fileDetails(file: Session, info: OpenedInfo, placement: Placement): OpenedFile {
  return {
    name: info.name,
    size: info.size,
    compressedSize: info.compressedSize,
    format: info.format,
    header: info.header,
    rows: info.rows,
    shards: info.shards,
    repairedBoundaries: info.repairedBoundaries,
    indexMs: info.indexMs,
    indexBytes: info.indexBytes,
    timestamp: file.timestamp,
    placement,
  };
}

/** Lines' times asked of a shard at once while placing lines. */
const TIMES_PER_REQUEST = 8 * 4096;

/**
 * Joins `files`, each open, into one list in time order. Each file's chosen
 * fields are stored first (they include its timestamp field, when one was
 * found), then its times are read where block summaries don't settle the
 * order, and its columns are joined with the others' by name. Searches of
 * the files on their own are dropped.
 */
async function openSet(files: Session[], stillCurrent: () => void): Promise<FileSet> {
  const started = performance.now();
  for (const file of files) {
    file.searches = [];
    file.searchRun = 0;
    file.countRun = 0;
  }
  const placing = progressReporter("place", files.reduce((sum, f) => sum + f.bytes, 0));
  const readies = await Promise.all(
    files.map((file, i) => {
      const stored = file.stored;
      if (stored && file.fieldsStored === file.fieldsRun) return Promise.resolve(stored);
      return new Promise<FieldsReady>((resolve, reject) => {
        storeFieldsOf(file, file.kept, {
          progress: (_, bytesDone) => placing(i, bytesDone),
          ready: (_, ready) => resolve(ready),
          failed: (_, message) => reject(new Error(`${file.info.name}: ${message}`)),
        });
      });
    }),
  );
  stillCurrent();

  const merger = new Merger();
  let order: LineOrder;
  let codes: Float64Array;
  let timesRead: number;
  try {
    for (const file of files) merger.addFile(file.info.rows, await timeSummaries(file));
    stillCurrent();
    for (let step = merger.run(); step.length >= 2; step = merger.run()) {
      const [f, row] = [step[0]!, step[1]!];
      merger.giveTimes(f, row, await lineTimes(files[f]!, row));
      stillCurrent();
    }
    codes = merger.placements();
    timesRead = merger.timesGiven();
    order = merger.finish();
  } finally {
    merger.free();
  }

  const { ready, columnsOf, candidates } = joinColumns(files, readies);
  const infos = files.map((f) => f.info);
  const total = (pick: (info: OpenedInfo) => number) => infos.reduce((sum, i) => sum + pick(i), 0);
  const formats = new Set(infos.map((i) => i.format));
  const info: OpenedInfo = {
    name: `${files.length} files`,
    size: total((i) => i.size),
    format: formats.size === 1 ? infos[0]!.format : "text",
    candidates,
    sampled: total((i) => i.sampled),
    kept: ready.kept,
    rows: total((i) => i.rows),
    shards: total((i) => i.shards),
    repairedBoundaries: total((i) => i.repairedBoundaries),
    indexMs: Math.max(...infos.map((i) => i.indexMs)),
    indexBytes: total((i) => i.indexBytes),
    wasmBytes: total((i) => i.wasmBytes),
    files: files.map((f, i) => fileDetails(f, f.info, placementFrom(codes, i))),
    placing: {
      timesRead,
      ms: performance.now() - started,
      orderBytes: order.memoryBytes(),
    },
  };
  return { files, order, columnsOf, info, ready };
}

/**
 * Each shard's time summary for merging, each prefixed with its length, in
 * file order; empty if the file has no kept timestamp field.
 */
async function timeSummaries(file: Session): Promise<Float64Array> {
  const timestamp = file.timestamp;
  if (!timestamp) return new Float64Array();
  const replies = await Promise.all(
    file.shards.map((shard) =>
      call(shard, (reqId) => ({ type: "timeSummary", reqId, timestamp, header: file.header })),
    ),
  );
  const parts: number[] = [];
  for (const reply of replies) {
    if (reply.type !== "timeSummary" || reply.values.length === 0) return new Float64Array();
    parts.push(reply.values.length, ...reply.values);
  }
  return Float64Array.from(parts);
}

/** The kept times of `file`'s lines from `row`, up to the end of its shard. */
async function lineTimes(file: Session, row: number): Promise<Float64Array> {
  const shard = shardHolding(file, row);
  const localFrom = row - shard.firstRow;
  const count = Math.min(TIMES_PER_REQUEST, shard.records - localFrom);
  const timestamp = file.timestamp ?? "";
  const reply = await call(shard, (reqId) => ({
    type: "rowTimes",
    reqId,
    timestamp,
    header: file.header,
    localFrom,
    count,
  }));
  if (reply.type !== "rowTimes" || reply.times.length === 0) {
    throw new Error(`${file.info.name}: the times of its lines couldn't be read; open it again.`);
  }
  return reply.times;
}

/** File `i`'s placement, from the merger's `[code, backward, timed]` per file. */
function placementFrom(codes: Float64Array, i: number): Placement {
  const [code, backward, timed] = [codes[3 * i], codes[3 * i + 1]!, codes[3 * i + 2]!];
  if (code === 1) return { kind: "no-timestamp" };
  if (code === 2) return { kind: "no-times" };
  if (code === 3) return { kind: "out-of-order", backward, timed };
  return { kind: "merged" };
}

/**
 * The columns shown for several files: each file's time field in one column
 * and its level field in another, named after the first file's, then every
 * other field by name, in the order first found. Also every file's
 * candidates by name, and for each file where its stored fields go.
 */
function joinColumns(
  files: Session[],
  readies: FieldsReady[],
): { ready: FieldsReady; columnsOf: number[][]; candidates: Candidate[] } {
  const candidates: Candidate[] = [];
  const byName = new Map<string, number>();
  for (const file of files) {
    for (const c of file.candidates) {
      const at = byName.get(c.name);
      if (at === undefined) {
        byName.set(c.name, candidates.length);
        candidates.push({ ...c, column: -1 });
      } else {
        candidates[at]!.present += c.present;
      }
    }
  }
  const columns: { key: string; name: string; kind: number; missing: number }[] = [];
  const keyOf = (field: FieldSpec) =>
    field.kind === 0 ? "#time" : field.kind === 1 ? "#level" : field.name;
  for (const ready of readies) {
    for (const field of ready.fields) {
      const key = keyOf(field);
      const column = columns.find((c) => c.key === key);
      if (column) column.kind = Math.max(column.kind, field.kind);
      else columns.push({ key, name: field.name, kind: field.kind, missing: 0 });
    }
  }
  // Time first, then level, then the rest as found.
  const rank = (key: string) => (key === "#time" ? 0 : key === "#level" ? 1 : 2);
  columns.sort((a, b) => rank(a.key) - rank(b.key));
  const columnsOf = readies.map((ready, f) =>
    columns.map((column) => {
      const at = ready.fields.findIndex((field) => keyOf(field) === column.key);
      column.missing += at < 0 ? files[f]!.info.rows : ready.fields[at]!.missing;
      return at;
    }),
  );
  const sum = (pick: (ready: FieldsReady) => number) =>
    readies.reduce((total, r) => total + pick(r), 0);
  return {
    ready: {
      kept: columns.map((c) => byName.get(c.name) ?? -1),
      fields: columns.map((c) => ({ name: c.name, kind: c.kind, column: -1, missing: c.missing })),
      fieldBytes: sum((r) => r.fieldBytes),
      wasmBytes: sum((r) => r.wasmBytes),
      fieldsMs: Math.max(...readies.map((r) => r.fieldsMs)),
    },
    columnsOf,
    candidates,
  };
}

/** Sessions still opening, so closing can stop their shards too. */
const pendingSessions = new Set<Session>();

/** Numbers each request to store fields, across files, so replies can't mix. */
let lastFieldsRun = 0;

/**
 * Has every shard of the open file read its slice again and store the
 * candidates at `kept` (indexes into the session's candidates), replacing any
 * stored. Reports progress and the result to the page under `openId` and the
 * new run number, which it returns with `kept` in stored order: time first,
 * then level, then the rest as given. Messages stop if another file is opened
 * or another run starts. Throws if no single file is open, or `kept` names a
 * field that can't be kept, names one twice, or holds more than eight.
 */
function storeFields(openId: number, kept: number[]): { run: number; kept: number[] } {
  const current = session;
  if (!current?.ready) throw new Error("No file is open.");
  return storeFieldsOf(current, kept, {
    progress: (run, bytesDone) =>
      send({ type: "fieldsProgress", openId, run, bytesDone, bytesTotal: current.bytes }),
    ready: (run, ready) => send({ type: "fieldsReady", openId, run, ready }),
    failed: (run, message) => send({ type: "fieldsFailed", openId, run, message }),
  });
}

/** Where {@link storeFieldsOf} reports, each with the run. */
interface FieldsHandlers {
  progress: (run: number, bytesDone: number) => void;
  ready: (run: number, ready: FieldsReady) => void;
  failed: (run: number, message: string) => void;
}

/**
 * Has every shard of `current` store the candidates at `kept`, as
 * {@link storeFields} describes, reporting to `handlers` until the file is
 * closed or another run starts. Returns the run and the stored order.
 */
function storeFieldsOf(
  current: Session,
  kept: number[],
  handlers: FieldsHandlers,
): { run: number; kept: number[] } {
  const ordered = orderKept(current.candidates, kept);
  const run = ++lastFieldsRun;
  current.fieldsRun = run;
  current.kept = ordered;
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
  const generation = openGeneration;
  const stillCurrent = () =>
    openGeneration === generation && current.fieldsRun === run && !failed;

  shards.forEach((shard, i) => {
    shard.onFields = (message) => {
      if (message.run !== run || !stillCurrent()) return;
      if (message.type === "fieldsProgress") {
        bytesDone[i] = message.bytesDone;
        const now = performance.now();
        if (now - lastReport < PROGRESS_EVERY_MS) return;
        lastReport = now;
        handlers.progress(run, bytesDone.reduce((sum, b) => sum + b, 0));
      } else if (message.type === "fieldsFailed") {
        failed = true;
        handlers.failed(run, `Shard ${i + 1}: ${message.message}`);
      } else {
        stored[i] = message;
        if (stored.filter(Boolean).length < shards.length) return;
        current.fieldsStored = run;
        current.stored = {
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
        };
        handlers.ready(run, current.stored);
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
 * Indexes each slice in its own shard, reporting the bytes indexed. Resolves
 * with the shards in slice order; rejects as soon as any fails.
 */
function indexSlices(
  target: Session,
  module: WebAssembly.Module,
  file: File,
  slices: Slice[],
  how: { averageBytes: number; format: Format; report: (bytesDone: number) => void },
): Promise<IndexedShard[]> {
  const bytesDone = new Array<number>(slices.length).fill(0);
  const reportProgress = () => how.report(bytesDone.reduce((sum, b) => sum + b, 0));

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
            } else if (
              message.type === "searchProgress" ||
              message.type === "searchDone" ||
              message.type === "searchFailed"
            ) {
              shard.onSearch?.(message);
            } else if (
              message.type === "countProgress" ||
              message.type === "countDone" ||
              message.type === "countFailed"
            ) {
              shard.onCount?.(message);
            } else if (
              message.type === "rows" ||
              message.type === "timeRange" ||
              message.type === "histogram" ||
              message.type === "timeSummary" ||
              message.type === "rowTimes"
            ) {
              shard.pending.get(message.reqId)?.resolve(message);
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

/**
 * Closes whatever is open, or still opening, except the files in `keep`:
 * stops their shards and fails their waiting requests. Work under way for
 * an older open then finds it was superseded.
 */
function closeSession(keep: Set<Session> = new Set()): void {
  openGeneration++;
  const open = [...(fileSet?.files ?? []), ...(session ? [session] : []), ...pendingSessions];
  for (const file of open) {
    if (keep.has(file)) continue;
    for (const worker of file.workers) worker.terminate();
    for (const shard of file.shards) {
      for (const waiting of shard.pending.values()) waiting.reject(new SupersededError());
    }
  }
  fileSet?.order.free();
  pendingSessions.clear();
  session = null;
  fileSet = null;
}

/**
 * Up to `count` records (at most 200) from whole-file row `from`, or none if no
 * file is ready. Each shard's part is one batch, or a few for records so long
 * that a batch would pass the 16 MB read limit.
 */
async function readRows(from: number, count: number): Promise<RowView[]> {
  if (fileSet) return readSetRows(fileSet, from, count);
  const current = session;
  if (!current?.ready || current.shards.length === 0) return [];
  return readFileRows(current, from, count);
}

/**
 * Up to `count` lines (at most 200) of several files from place `from` in
 * their order. In any stretch of the order a file's lines follow each other,
 * so each file's part is one request, and the files are asked at once.
 */
async function readSetRows(set: FileSet, from: number, count: number): Promise<RowView[]> {
  const wanted = Math.min(count, MAX_ROWS_PER_REQUEST, Math.max(0, set.info.rows - from));
  const runs = set.order.runs(from, wanted);
  const parts = new Map<number, { first: number; lines: number }>();
  for (let k = 0; k + 2 < runs.length; k += 3) {
    const [f, first, lines] = [runs[k]!, runs[k + 1]!, runs[k + 2]!];
    const part = parts.get(f);
    if (part) part.lines = first + lines - part.first;
    else parts.set(f, { first, lines });
  }
  const read = new Map(
    await Promise.all(
      [...parts].map(
        async ([f, { first, lines }]) =>
          [f, await readFileRows(set.files[f]!, first, lines)] as const,
      ),
    ),
  );
  const rows: RowView[] = [];
  const next = new Map<number, number>();
  for (let k = 0; k + 2 < runs.length; k += 3) {
    const [f, lines] = [runs[k]!, runs[k + 2]!];
    const got = read.get(f) ?? [];
    const columns = set.columnsOf[f] ?? [];
    for (let n = 0; n < lines; n++) {
      const at = next.get(f) ?? 0;
      next.set(f, at + 1);
      const row = got[at];
      if (!row) return rows;
      const fields = columns.map((c) => (c < 0 ? null : (row.fields[c] ?? null)));
      rows.push({ ...row, file: f, fields });
    }
  }
  return rows;
}

/** Up to `count` records (at most 200) of `current` from its row `from`. */
async function readFileRows(current: Session, from: number, count: number): Promise<RowView[]> {
  const last = current.shards[current.shards.length - 1]!;
  const total = last.firstRow + last.records;
  const wanted = Math.min(count, MAX_ROWS_PER_REQUEST, Math.max(0, total - from));

  const rows: RowView[] = [];
  let row = from;
  while (rows.length < wanted) {
    const shard = shardHolding(current, row);
    const local = row - shard.firstRow;
    const batch = Math.min(wanted - rows.length, shard.records - local);
    const got = (await askShard(shard, local, batch)).rows;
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

/** One message for the whole batch; with `search`, positions count its matches. */
async function askShard(shard: ShardHandle, localFrom: number, count: number, search?: number) {
  const reply = await call(shard, (reqId) => ({ type: "rows", reqId, localFrom, count, search }));
  if (reply.type !== "rows") throw new Error("A shard replied with something other than rows.");
  return reply as ShardRows;
}

/** Sends `shard` the request `make` builds around a fresh request number. */
function call(shard: ShardHandle, make: (reqId: number) => ShardRequest): Promise<ShardReply> {
  return new Promise<ShardReply>((resolve, reject) => {
    const reqId = nextShardRequestId++;
    shard.pending.set(reqId, { resolve, reject });
    shard.worker.postMessage(make(reqId));
  });
}

/**
 * Rows over time in at most `buckets` round buckets spanning the file's
 * kept times: every row, or with `search`, a kept run, its matches. Each
 * shard counts its own rows, from memory. Unavailable, with the reason, if
 * the file has no timestamp field, it isn't kept, or fields are still being
 * stored.
 */
async function histogramOf(
  buckets: number,
  search?: number,
): Promise<{ histogram: HistogramView | null; unavailable?: string }> {
  if (fileSet) return { histogram: null, unavailable: SEVERAL_FILES };
  const current = session;
  if (!current?.ready) return { histogram: null, unavailable: "No file is open." };
  const timestamp = current.timestamp;
  if (!timestamp) return { histogram: null, unavailable: "This file has no timestamp field." };
  const run = current.fieldsRun;
  if (current.fieldsStored !== run) {
    return { histogram: null, unavailable: "Waiting for the kept fields." };
  }
  const header = current.header;
  if (current.timeRange?.run !== run) {
    const ranges = await Promise.all(
      current.shards.map((shard) =>
        call(shard, (reqId) => ({ type: "timeRange", reqId, timestamp, header })),
      ),
    );
    let range: [number, number] | null = null;
    for (const reply of ranges) {
      if (reply.type !== "timeRange" || reply.range.length < 2) continue;
      const [lo, hi] = [reply.range[0]!, reply.range[1]!];
      range = range ? [Math.min(range[0], lo), Math.max(range[1], hi)] : [lo, hi];
    }
    current.timeRange = { run, range };
  }
  const range = current.timeRange.range;
  if (!range) {
    const unavailable = `The timestamp field, ${timestamp}, isn't kept in memory, or has no times.`;
    return { histogram: null, unavailable };
  }
  const [start, width, count] = Array.from(histogramBuckets(range[0], range[1], buckets));
  const replies = await Promise.all(
    current.shards.map((shard) =>
      call(shard, (reqId) => ({
        type: "histogram",
        reqId,
        timestamp,
        header,
        search,
        start: start!,
        width: width!,
        count: count!,
      })),
    ),
  );
  const n = count!;
  const view: HistogramView = {
    start: start!,
    width: width!,
    counts: new Array<number>(n).fill(0),
    errors: new Array<number>(n).fill(0),
    untimed: 0,
  };
  for (const reply of replies) {
    if (reply.type !== "histogram") continue;
    const v = reply.values;
    for (let b = 0; b < n; b++) {
      view.counts[b]! += v[b] ?? 0;
      view.errors[b]! += v[n + b] ?? 0;
    }
    view.untimed += v[2 * n] ?? 0;
  }
  return { histogram: view };
}

/**
 * Up to `count` (at most 200) matches of kept search `run`, from position
 * `from` among them. Each shard holds its own matches, so a position is
 * mapped to a shard by counting the matches of the shards before it. Throws
 * if the search is no longer kept.
 */
async function readMatches(run: number, from: number, count: number): Promise<RowView[]> {
  refuseSeveral();
  const current = session;
  if (!current?.ready) return [];
  const kept = current.searches.find((s) => s.run === run);
  if (!kept) throw new Error("This search's results are no longer kept; run it again.");
  const total = kept.result.matches;
  const wanted = Math.min(count, MAX_ROWS_PER_REQUEST, Math.max(0, total - from));
  const rows: RowView[] = [];
  let position = from;
  while (rows.length < wanted) {
    let before = 0;
    let s = 0;
    while (s < current.shards.length && before + kept.matches[s]! <= position) {
      before += kept.matches[s]!;
      s++;
    }
    const shard = current.shards[s];
    if (!shard) break;
    const local = position - before;
    const batch = Math.min(wanted - rows.length, kept.matches[s]! - local);
    const got = await askShard(shard, local, batch, run);
    got.rows.forEach((r, k) => rows.push({ row: shard.firstRow + got.localRows[k]!, ...r }));
    if (got.rows.length === 0) break;
    position += got.rows.length;
  }
  return rows;
}

/** Numbers each search across files, so replies can't mix. */
let lastSearchRun = 0;

/**
 * Runs search `text` on the open file, replacing any running search, and
 * replies to `id` with `searchStarted`, `searchCleared` or `searchMistake`.
 * Progress and the result follow under the search's run. A search run
 * moments ago is reused; one that narrows a kept search only checks its
 * matches. Throws if no file is open.
 */
function search(id: number, text: string): void {
  refuseSeveral();
  const current = session;
  if (!current?.ready) throw new Error("No file is open.");
  const check = checkSearch(
    text,
    current.format,
    current.header ?? undefined,
    current.timestamp ?? undefined,
  );
  let standard: string;
  try {
    if (!check.isOk()) {
      const { message, start, end } = {
        message: check.message(),
        start: check.start(),
        end: check.end(),
      };
      send({ type: "searchMistake", id, message, start, end });
      return;
    }
    standard = check.standard();
  } finally {
    check.free();
  }
  // Older kept searches; this one will be kept after them.
  const keep = current.searches.slice(-(KEPT_SEARCHES - 1)).map((s) => s.run);
  if (!standard) {
    stopShardSearches(current, keep);
    send({ type: "searchCleared", id });
    return;
  }
  const same = current.searches.find((s) => s.standard === standard);
  if (same) {
    stopShardSearches(current, keep);
    current.searches = [...current.searches.filter((s) => s !== same), same];
    current.searchRun = same.run;
    send({ type: "searchStarted", id, run: same.run, standard });
    const result = { ...same.result, elapsedMs: 0, reused: true };
    send({ type: "searchDone", run: same.run, result });
    return;
  }
  const broader = current.searches
    .filter((s) => searchNarrows(standard, s.standard))
    .sort((a, b) => a.result.matches - b.result.matches)[0];
  const run = ++lastSearchRun;
  current.searchRun = run;
  // The shards hold one search or count at a time; this search replaces a count.
  forgetCount(current);
  send({ type: "searchStarted", id, run, standard });
  runOnShards(current, run, standard, broader?.run ?? null, keep);
}

/** Stops passing on a running count's messages. */
function forgetCount(current: Session): void {
  current.countRun = 0;
  for (const shard of current.shards) shard.onCount = undefined;
}

/** Stops the shards' running search, keeping the finished runs in `keep`. */
function stopShardSearches(current: Session, keep: number[]): void {
  current.searchRun = 0;
  forgetCount(current);
  for (const shard of current.shards) {
    shard.onSearch = undefined;
    const request: ShardRequest = { type: "stopSearch", keep };
    shard.worker.postMessage(request);
  }
}

/** Sends search `run` to every shard and gathers their answers. */
function runOnShards(
  current: Session,
  run: number,
  standard: string,
  within: number | null,
  keep: number[],
): void {
  const shards = current.shards;
  const started = performance.now();
  const bytesDone = new Array<number>(shards.length).fill(0);
  const bytesTotal = new Array<number>(shards.length).fill(0);
  const done: Extract<SearchMessage, { type: "searchDone" }>[] = [];
  let lastReport = 0;
  let failed = false;
  const stillCurrent = () => session === current && current.searchRun === run && !failed;

  shards.forEach((shard, i) => {
    shard.onSearch = (message) => {
      if (message.run !== run || !stillCurrent()) return;
      if (message.type === "searchProgress") {
        bytesDone[i] = message.bytesDone;
        bytesTotal[i] = message.bytesTotal;
        const now = performance.now();
        if (now - lastReport < PROGRESS_EVERY_MS) return;
        lastReport = now;
        send({
          type: "searchProgress",
          run,
          bytesDone: bytesDone.reduce((sum, b) => sum + b, 0),
          bytesTotal: bytesTotal.reduce((sum, b) => sum + b, 0),
        });
      } else if (message.type === "searchFailed") {
        failed = true;
        // Nothing is running any more, so counting can start.
        current.searchRun = 0;
        send({ type: "searchFailed", run, message: `Shard ${i + 1}: ${message.message}` });
      } else {
        done[i] = message;
        if (done.filter(Boolean).length < shards.length) return;
        const sum = (pick: (d: (typeof done)[number]) => number) =>
          done.reduce((total, d) => total + pick(d), 0);
        const result: SearchResult = {
          matches: sum((d) => d.matches),
          certain: sum((d) => d.certain),
          checked: sum((d) => d.checked),
          bytesRead: sum((d) => d.bytesRead),
          elapsedMs: performance.now() - started,
          narrowed: within ?? undefined,
          reused: false,
        };
        const kept = current.searches.filter((s) => keep.includes(s.run));
        const matches = done.map((d) => d.matches);
        current.searches = [...kept, { run, standard, matches, result }];
        send({ type: "searchDone", run, result });
      }
    };
    const request: ShardRequest = {
      type: "search",
      run,
      standard,
      header: current.header,
      timestamp: current.timestamp,
      within,
      keep,
    };
    shard.worker.postMessage(request);
  });
}

/**
 * Counts the values of `field` among every row, or with `search`, a kept
 * search's matches, replacing any running count, and replies to `id` with
 * `countStarted`. Progress and the result follow under the count's run.
 * Throws if no file is open, a search is still running, or `search` is no
 * longer kept.
 */
function count(id: number, field: string, search?: number): void {
  refuseSeveral();
  const current = session;
  if (!current?.ready) throw new Error("No file is open.");
  const running =
    current.searchRun !== 0 && !current.searches.some((s) => s.run === current.searchRun);
  if (running) throw new Error("Wait for the search to finish, then count.");
  if (search !== undefined && !current.searches.some((s) => s.run === search)) {
    throw new Error("This search's results are no longer kept; run it again.");
  }
  const run = ++lastSearchRun;
  forgetCount(current);
  current.countRun = run;
  send({ type: "countStarted", id, run });

  const shards = current.shards;
  const started = performance.now();
  const bytesDone = new Array<number>(shards.length).fill(0);
  const bytesTotal = new Array<number>(shards.length).fill(0);
  const done: Extract<CountMessage, { type: "countDone" }>[] = [];
  let lastReport = 0;
  let failed = false;
  const stillCurrent = () => session === current && current.countRun === run && !failed;
  shards.forEach((shard, i) => {
    shard.onCount = (message) => {
      if (message.run !== run || !stillCurrent()) return;
      if (message.type === "countProgress") {
        bytesDone[i] = message.bytesDone;
        bytesTotal[i] = message.bytesTotal;
        const now = performance.now();
        if (now - lastReport < PROGRESS_EVERY_MS) return;
        lastReport = now;
        send({
          type: "countProgress",
          run,
          bytesDone: bytesDone.reduce((sum, b) => sum + b, 0),
          bytesTotal: bytesTotal.reduce((sum, b) => sum + b, 0),
        });
      } else if (message.type === "countFailed") {
        failed = true;
        send({ type: "countFailed", run, message: `Shard ${i + 1}: ${message.message}` });
      } else {
        done[i] = message;
        if (done.filter(Boolean).length < shards.length) return;
        const elapsedMs = performance.now() - started;
        current.countRun = 0;
        send({ type: "countDone", run, counts: addCounts(field, search, done, elapsedMs) });
      }
    };
    const request: ShardRequest = {
      type: "count",
      run,
      field,
      header: current.header,
      timestamp: current.timestamp,
      search: search ?? null,
    };
    shard.worker.postMessage(request);
  });
}

/**
 * Adds up every shard's counts of `field`: the values with their rows, the
 * {@link SHOWN_VALUES} most common first, and the rest as other.
 */
function addCounts(
  field: string,
  search: number | undefined,
  shards: Extract<CountMessage, { type: "countDone" }>[],
  elapsedMs: number,
): FieldCounts {
  const texts = new Map<string, number>();
  const numbers = new Map<number, number>();
  const totals = [0, 0, 0, 0, 0];
  let summary: { count: number; min: number; max: number; sum: number } | null = null;
  for (const shard of shards) {
    shard.texts.forEach((t, k) => texts.set(t, (texts.get(t) ?? 0) + shard.textCounts[k]!));
    shard.numbers.forEach((n, k) => numbers.set(n, (numbers.get(n) ?? 0) + shard.numberCounts[k]!));
    for (let k = 0; k < totals.length; k++) totals[k]! += shard.totals[k] ?? 0;
    if (shard.totals.length >= 9) {
      const [count, min, max, sum] = shard.totals.slice(5, 9) as [number, number, number, number];
      summary = summary
        ? {
            count: summary.count + count,
            min: Math.min(summary.min, min),
            max: Math.max(summary.max, max),
            sum: summary.sum + sum,
          }
        : { count, min, max, sum };
    }
  }
  const values: CountedValue[] = [
    ...[...numbers].map(([n, rows]) => ({ text: String(n), number: true, rows, n })),
    ...[...texts].map(([text, rows]) => ({ text, number: false, rows, n: 0 })),
  ]
    // Most rows first; ties put numbers in order, then text by code point.
    .sort(
      (a, b) =>
        b.rows - a.rows ||
        Number(b.number) - Number(a.number) ||
        a.n - b.n ||
        (a.text < b.text ? -1 : a.text > b.text ? 1 : 0),
    )
    .map(({ text, number, rows }) => ({ text, number, rows }));
  const shown = values.slice(0, SHOWN_VALUES);
  const [rows, missing, uncounted, fromMemory, read] = totals as [
    number,
    number,
    number,
    number,
    number,
  ];
  const rest = values.slice(SHOWN_VALUES).reduce((sum, v) => sum + v.rows, 0);
  return {
    field,
    search,
    rows,
    missing,
    values: shown,
    other: rest + uncounted,
    distinct: values.length,
    uncounted,
    numbers: summary
      ? {
          count: summary.count,
          min: summary.min,
          max: summary.max,
          mean: summary.sum / summary.count,
        }
      : undefined,
    fromMemory,
    read,
    elapsedMs,
  };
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
