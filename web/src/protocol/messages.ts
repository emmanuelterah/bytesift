/**
 * Messages between the page, the coordinator and the shards. All three import
 * these types, so a change is type-checked on every side. This is the built
 * part of the protocol in docs/ARCHITECTURE.md.
 */

/** The formats the engine recognises. */
export type Format = "jsonl" | "logfmt" | "csv" | "text";

/** One record as a shard returns it. */
export interface ShardRow {
  /** Cut to {@link ROW_TEXT_LIMIT} characters. */
  text: string;
  /** `text` is shorter than the record. */
  truncated: boolean;
  /** The stored fields, in {@link OpenedInfo.fields} order; null where missing. */
  fields: (string | null)[];
}

/** One record, ready to display. */
export interface RowView extends ShardRow {
  /** In its file, from 0. */
  row: number;
  /** With several files open, the file's place in {@link OpenedInfo.files}. */
  file?: number;
}

/** How a kept field is stored; the order matches the engine's codes 0 to 4. */
export const STORED_KINDS = ["time", "level", "small number", "number", "text"] as const;

/** A field found at the start of a file, and whether it can be kept. */
export interface Candidate {
  name: string;
  /** CSV column, or -1 for a named key. */
  column: number;
  /** Sampled records that have it. */
  present: number;
  /** Index into {@link STORED_KINDS}, or 255 if it can't be kept. */
  kind: number;
  /** Why it can't be kept; empty if it can. */
  refusal: string;
}

/** The most fields kept in memory at once. */
export const MAX_KEPT_FIELDS = 8;

/** A field kept in memory. */
export interface FieldSpec {
  name: string;
  /** Index into {@link STORED_KINDS}. */
  kind: number;
  /** CSV column, or -1 for a named key. */
  column: number;
}

export const ROW_TEXT_LIMIT = 16 * 1024;
export const MAX_ROWS_PER_REQUEST = 200;
/** Finished searches the coordinator and shards keep, for reuse and narrowing. */
export const KEPT_SEARCHES = 8;
/** The sample outage to make: its format and about how big. */
export interface SampleRequest {
  format: "jsonl" | "csv" | "logfmt";
  megabytes: number;
}

/** The sample outage's file name, by format; the page knows the sample by it. */
export const SAMPLE_NAMES: Record<SampleRequest["format"], string> = {
  jsonl: "sample-outage.jsonl",
  csv: "sample-outage.csv",
  logfmt: "sample-outage.log",
};

/** The most files open at once. */
export const MAX_FILES = 16;
/** The most values a count shows; the rest are added up as other. */
export const SHOWN_VALUES = 20;

// ---------- page -> coordinator ----------

/** The reply carries the same `id`. */
export type UiRequest =
  /**
   * Opens `files` (at most {@link MAX_FILES}), replacing whatever is open, or
   * with `add`, adding them to the files open. Several files are shown as one
   * list in time order. With `sample`, makes the sample outage in this
   * browser and opens it instead.
   */
  | { id: number; type: "open"; files: File[]; add?: boolean; sample?: SampleRequest }
  /**
   * Rows from position `from`: of the whole file, or with `search`, a
   * finished search's run, of its matches.
   */
  | { id: number; type: "rows"; from: number; count: number; search?: number }
  /**
   * Runs `text` as typed, replacing any running search. The reply is
   * `searchStarted`, `searchCleared` for a blank search, or `searchMistake`.
   */
  | { id: number; type: "search"; text: string }
  /**
   * Rows over time in at most `buckets` buckets: every row, or with `search`,
   * a finished run, its matches. Replies with `histogram`.
   */
  | { id: number; type: "histogram"; buckets: number; search?: number }
  /**
   * Runs `text` once on every open file for the speed test: fresh, never
   * reused or narrowed, and not kept. Refused while a search or count runs.
   */
  | { id: number; type: "timeSearch"; text: string }
  /**
   * Counts the values of `field`, named as in a search, among every row or,
   * with `search`, a finished run's matches, replacing any running count.
   * The reply is `countStarted`; progress and the result follow by run.
   */
  | { id: number; type: "count"; field: string; search?: number }
  /**
   * Keep these fields instead, as indexes into {@link OpenedInfo.candidates}.
   * The reply is `fieldsStarted`; fields that can't be kept are refused.
   */
  | { id: number; type: "setFields"; kept: number[] }
  /**
   * Saves the index and kept fields of every open file in this browser, so
   * opening the same file again is nearly instant. Replies `remembered`.
   */
  | { id: number; type: "remember" }
  /** Deletes the saved indexes of every open file. Replies `remembered`. */
  | { id: number; type: "forget" }
  /** Lists what is in the browser's private storage. Replies `stored`. */
  | { id: number; type: "stored" }
  /** Deletes the stored items `keys`, then replies `stored`. */
  | { id: number; type: "deleteStored"; keys: string[] }
  | { id: number; type: "close" };

// ---------- coordinator -> page ----------

/** Facts about an opened file. */
/** Where a file's lines go among several files'. */
export type Placement =
  | { kind: "merged" }
  /** After the merged files: no timestamp field was found and kept. */
  | { kind: "no-timestamp" }
  /** After the merged files: no line's time could be read. */
  | { kind: "no-times" }
  /** After the merged files: more than 1 in 100 timed lines go back in time. */
  | { kind: "out-of-order"; backward: number; timed: number };

/** One of several open files. */
export interface OpenedFile {
  name: string;
  /** Bytes indexed: the unpacked size for gzip files. */
  size: number;
  /** Only for gzip files. */
  compressedSize?: number;
  format: Format;
  /** Only for CSV. */
  header?: string;
  rows: number;
  shards: number;
  repairedBoundaries: number;
  indexMs: number;
  indexBytes: number;
  /** The field its lines are placed by, if one was found. */
  timestamp: string | null;
  placement: Placement;
  /** Whether its index is saved in this browser. */
  remembered: boolean;
  /** Whether it was opened from a saved index instead of being read. */
  restored: boolean;
  /** False for the sample outage, which is made afresh each time. */
  rememberable: boolean;
}

/** One thing in the browser's private storage. */
export interface StoredItem {
  /** Its name in storage, for deleting it. */
  key: string;
  kind: "unpacked" | "index";
  /** The file it was made from. */
  name: string;
  bytes: number;
  /** When it was written, in ms since 1970. */
  when: number;
  /** False if writing it never finished; it isn't used, and can be deleted. */
  complete: boolean;
  /** An open file is read from it, so it can't be deleted until that file is closed. */
  inUse: boolean;
}

/**
 * What's open: one file, or several shown as one. With several, the fields
 * describe them together: `name` says how many, `rows` and the costs are
 * totals, `candidates` are every file's fields by name, and `kept` the
 * columns shown; `files` has each file's own details.
 */
export interface OpenedInfo {
  name: string;
  /** Bytes indexed: the unpacked size for gzip files. */
  size: number;
  /** Only for gzip files. */
  compressedSize?: number;
  format: Format;
  /** Only for CSV; not counted as a record. */
  header?: string;
  /** Every field found in the records sampled, for the field picker. */
  candidates: Candidate[];
  /** Records sampled to find them. */
  sampled: number;
  /** Indexes into `candidates` of the fields kept; they fill in after opening. */
  kept: number[];
  rows: number;
  shards: number;
  /**
   * CSV shard starts guessed inside a quoted value and moved. Each cost
   * re-reading the two slices next to it.
   */
  repairedBoundaries: number;
  indexMs: number;
  /** All shards' indexes. */
  indexBytes: number;
  /** All shards' engine instances, before fields are stored. */
  wasmBytes: number;
  /** Each file, in the order opened; one entry for a single file. */
  files: OpenedFile[];
  /** With several files: what placing their lines in time order cost. */
  placing?: {
    /** Lines whose times were read to place them; the rest went by block. */
    timesRead: number;
    ms: number;
    /** Memory the order takes: about a byte a line. */
    orderBytes: number;
  };
}

/** The kept fields, once every shard has stored them. */
export interface FieldsReady {
  /** Indexes into {@link OpenedInfo.candidates}, in stored order. */
  kept: number[];
  /**
   * With how many records lack each. A small-number field that met a bigger
   * value is reported as a number.
   */
  fields: (FieldSpec & { missing: number })[];
  /** Heap bytes of every shard's stored fields. */
  fieldBytes: number;
  /** All shards' engine instances, fields included. */
  wasmBytes: number;
  /** From the request to store them until the last shard finished. */
  fieldsMs: number;
}

/** How a finished search went. */
export interface SearchResult {
  /** Records matched. */
  matches: number;
  /** Settled from memory, without reading their records. */
  certain: number;
  /** Records read and checked. */
  checked: number;
  /** Bytes read to check them. */
  bytesRead: number;
  /** From the request until the last shard finished; 0 if reused. */
  elapsedMs: number;
  /** The run of an earlier search whose matches were the only candidates. */
  narrowed?: number;
  /** The same search had just been run, so its results were reused. */
  reused: boolean;
}

/** Rows per stretch of time, from the kept timestamp field. */
export interface HistogramView {
  /** The first bucket's start, in milliseconds since 1970 (UTC). */
  start: number;
  /** Milliseconds per bucket. */
  width: number;
  /** Rows in each bucket. */
  counts: number[];
  /** Of those, rows at level error or fatal. */
  errors: number[];
  /** Rows counted that have no kept time. */
  untimed: number;
}

/** One value of a counted field. */
export interface CountedValue {
  /** As shown: the decoded text, or the number written the shortest way. */
  text: string;
  /** Whether the value reads as a number, so a search should compare it as one. */
  number: boolean;
  /** Rows with this value. */
  rows: number;
}

/** A field's values counted among every row or a search's matches. */
export interface FieldCounts {
  /** The field, as asked for. */
  field: string;
  /** The search run whose matches were counted; absent for every row. */
  search?: number;
  /** Rows counted. */
  rows: number;
  /** Of those, rows without the field. */
  missing: number;
  /** The most common values, most first, at most {@link SHOWN_VALUES}. */
  values: CountedValue[];
  /** Rows with a value not in `values`, including uncounted ones. */
  other: number;
  /** Distinct values counted. */
  distinct: number;
  /**
   * Rows whose value wasn't counted, because a shard had already counted
   * its limit of distinct values. When above 0, the counts are partial.
   */
  uncounted: number;
  /** Over the values that read as numbers; absent if none did. */
  numbers?: { count: number; min: number; max: number; mean: number };
  /** Rows settled from the kept fields, without reading their records. */
  fromMemory: number;
  /** Records read. */
  read: number;
  /** From the request until the last shard finished. */
  elapsedMs: number;
}

/** A reply carrying a request `id`, or progress. */
export type UiEvent =
  | {
      type: "progress";
      /**
       * `sample`: making the sample outage. `place`: reading several files'
       * times, to put their lines in order.
       */
      phase: "sample" | "decompress" | "index" | "place";
      bytesDone: number;
      /** 0 while unpacking, as the final size isn't known yet. */
      bytesTotal: number;
      mbPerSec: number;
    }
  | { type: "opened"; id: number; info: OpenedInfo }
  /** The new fields' run number and the order they will be stored in. */
  | { type: "fieldsStarted"; id: number; run: number; kept: number[] }
  /**
   * Field progress and results carry the `open` request's id as `openId`, and
   * the run they belong to: each set of fields stored is a new run.
   */
  | {
      type: "fieldsProgress";
      openId: number;
      run: number;
      bytesDone: number;
      bytesTotal: number;
    }
  | { type: "fieldsReady"; openId: number; run: number; ready: FieldsReady }
  | { type: "fieldsFailed"; openId: number; run: number; message: string }
  | { type: "rows"; id: number; from: number; rows: RowView[] }
  /** A search timed for the speed test, from sending it to the last shard's answer. */
  | { type: "searchTimed"; id: number; ms: number; result: SearchResult }
  /** What's open, with each file's `remembered` up to date. */
  | { type: "remembered"; id: number; info: OpenedInfo }
  /** Largest first, with the space used and allowed, in bytes, if known. */
  | { type: "stored"; id: number; items: StoredItem[]; usage?: number; quota?: number }
  /** Search messages carry the search's `run`; a newer run replaces older ones. */
  /** `unavailable` says why there is no histogram, such as no kept timestamp. */
  | { type: "histogram"; id: number; histogram: HistogramView | null; unavailable?: string }
  | { type: "searchStarted"; id: number; run: number; standard: string }
  | { type: "searchCleared"; id: number }
  /** A mistake in the search, at `[start, end)` in UTF-16 code units. */
  | { type: "searchMistake"; id: number; message: string; start: number; end: number }
  | { type: "searchProgress"; run: number; bytesDone: number; bytesTotal: number }
  | { type: "searchDone"; run: number; result: SearchResult }
  | { type: "searchFailed"; run: number; message: string }
  /** Count messages carry the count's `run`; a newer count replaces older ones. */
  | { type: "countStarted"; id: number; run: number }
  | { type: "countProgress"; run: number; bytesDone: number; bytesTotal: number }
  | { type: "countDone"; run: number; counts: FieldCounts }
  | { type: "countFailed"; run: number; message: string }
  | { type: "error"; id: number; message: string; superseded?: boolean };

// ---------- coordinator -> shard ----------

/** From the coordinator to one shard. */
export type ShardRequest =
  | {
      type: "init";
      shard: number;
      /** Compiled once, shared by every shard. */
      module: WebAssembly.Module;
      file: File;
      format: Format;
      /** Always a record start. */
      start: number;
      end: number;
      /** Measured from the start of the file. */
      averageRecordBytes: number;
      /** A saved shard to restore instead of reading the slice. */
      saved?: ArrayBuffer;
    }
  /** The index and stored fields as bytes, for remembering the file. */
  | { type: "save"; reqId: number }
  /** With `search`, a finished run, positions count its matches. */
  | { type: "rows"; reqId: number; localFrom: number; count: number; search?: number }
  /**
   * Run search `run`, a standard form, replacing any unfinished one. `within`
   * is a finished run it narrows. `keep` lists the finished runs to keep.
   */
  | {
      type: "search";
      run: number;
      standard: string;
      header: string | null;
      timestamp: string | null;
      within: number | null;
      keep: number[];
    }
  /** Stop any unfinished search or count, keeping the finished runs in `keep`. */
  | { type: "stopSearch"; keep: number[] }
  /**
   * Count `field`'s values among every row, or `search`'s matches, replacing
   * any unfinished search or count. `run` comes from the same numbering as
   * searches.
   */
  | {
      type: "count";
      run: number;
      field: string;
      header: string | null;
      timestamp: string | null;
      search: number | null;
    }
  /** The kept timestamp field's first and last time. */
  | { type: "timeRange"; reqId: number; timestamp: string; header: string | null }
  /** The kept times summarised for merging (see the engine's `timeSummary`). */
  | { type: "timeSummary"; reqId: number; timestamp: string; header: string | null }
  /** A finished search's matches as bits, 32 rows to a number, for several files. */
  | { type: "matchBits"; reqId: number; run: number }
  /** The kept times of `count` lines from `localFrom`, NaN for none. */
  | {
      type: "rowTimes";
      reqId: number;
      timestamp: string;
      header: string | null;
      localFrom: number;
      count: number;
    }
  /** Rows, or a finished search's matches, counted in `count` buckets of `width` ms. */
  | {
      type: "histogram";
      reqId: number;
      timestamp: string;
      header: string | null;
      search?: number;
      start: number;
      width: number;
      count: number;
    }
  /**
   * Read the range again and store these fields, replacing any stored. A
   * newer request stops an older one; messages carry the request's `run`.
   */
  | { type: "storeFields"; run: number; fields: FieldSpec[] };

// ---------- shard -> coordinator ----------

/** From a shard to the coordinator. */
export type ShardEvent =
  | { type: "progress"; shard: number; bytesDone: number }
  | {
      type: "indexed";
      shard: number;
      records: number;
      indexBytes: number;
      wasmBytes: number;
      /** CSV only, else 0; shows whether the next shard starts inside quotes. */
      quotes: number;
      /** When restored from a saved shard: its stored fields, as `fieldsStored` reports them. */
      restored?: { fieldBytes: number; missing: number[]; storedKinds: number[] };
    }
  | { type: "saved"; reqId: number; bytes: Uint8Array }
  | { type: "fieldsProgress"; shard: number; run: number; bytesDone: number }
  | {
      type: "fieldsStored";
      shard: number;
      run: number;
      fieldBytes: number;
      wasmBytes: number;
      /** Per field, in order. */
      missing: number[];
      /** Per field, in order: the kind each ended up stored as. */
      storedKinds: number[];
    }
  | { type: "fieldsFailed"; shard: number; run: number; message: string }
  /** `localRows` are each row's shard-local number. */
  | { type: "rows"; reqId: number; rows: ShardRow[]; localRows: number[] }
  /** `[first, last]` in milliseconds, or empty if there are no kept times. */
  | { type: "timeRange"; reqId: number; range: number[] }
  /** Empty if the timestamp field isn't kept. */
  | { type: "timeSummary"; reqId: number; values: number[] }
  | { type: "rowTimes"; reqId: number; times: Float64Array }
  | { type: "matchBits"; reqId: number; bits: Uint32Array }
  /** The counts, then the error counts, then the rows with no time. */
  | { type: "histogram"; reqId: number; values: number[] }
  | { type: "searchProgress"; shard: number; run: number; bytesDone: number; bytesTotal: number }
  | {
      type: "searchDone";
      shard: number;
      run: number;
      matches: number;
      certain: number;
      checked: number;
      bytesRead: number;
    }
  | { type: "searchFailed"; shard: number; run: number; message: string }
  | { type: "countProgress"; shard: number; run: number; bytesDone: number; bytesTotal: number }
  | {
      type: "countDone";
      shard: number;
      run: number;
      /** Values that aren't numbers, and the rows with each. */
      texts: string[];
      textCounts: number[];
      /** Values that read as numbers, and the rows with each. */
      numbers: number[];
      numberCounts: number[];
      /** `[rows, missing, uncounted, fromMemory, read]`, then `[count, min, max, sum]`. */
      totals: number[];
      bytesRead: number;
    }
  | { type: "countFailed"; shard: number; run: number; message: string }
  | { type: "error"; shard: number; reqId?: number; message: string };
