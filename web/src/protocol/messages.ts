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
  /** In the whole file, from 0. */
  row: number;
}

/** How a kept field is stored; the order matches the engine's codes 0 to 4. */
export const STORED_KINDS = ["time", "level", "small number", "number", "text"] as const;

/** A field kept in memory, as chosen when the file opened. */
export interface FieldSpec {
  name: string;
  /** Index into {@link STORED_KINDS}. */
  kind: number;
  /** CSV column, or -1 for a named key. */
  column: number;
}

export const ROW_TEXT_LIMIT = 16 * 1024;
export const MAX_ROWS_PER_REQUEST = 200;

// ---------- page -> coordinator ----------

/** The reply carries the same `id`. */
export type UiRequest =
  | { id: number; type: "open"; file: File }
  | { id: number; type: "rows"; from: number; count: number }
  | { id: number; type: "close" };

// ---------- coordinator -> page ----------

/** Facts about an opened file. */
export interface OpenedInfo {
  name: string;
  /** Bytes indexed: the unpacked size for gzip files. */
  size: number;
  /** Only for gzip files. */
  compressedSize?: number;
  format: Format;
  /** Only for CSV; not counted as a record. */
  header?: string;
  /** Fields chosen to keep in memory; they fill in after opening. */
  fields: FieldSpec[];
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
}

/** The kept fields, once every shard has stored them. */
export interface FieldsReady {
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

/** A reply carrying a request `id`, or progress. */
export type UiEvent =
  | {
      type: "progress";
      phase: "decompress" | "index";
      bytesDone: number;
      /** 0 while unpacking, as the final size isn't known yet. */
      bytesTotal: number;
      mbPerSec: number;
    }
  | { type: "opened"; id: number; info: OpenedInfo }
  /** Field progress and results carry the `open` request's id as `openId`. */
  | { type: "fieldsProgress"; openId: number; bytesDone: number; bytesTotal: number }
  | { type: "fieldsReady"; openId: number; ready: FieldsReady }
  | { type: "fieldsFailed"; openId: number; message: string }
  | { type: "rows"; id: number; from: number; rows: RowView[] }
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
      /** Fields to store when asked, after indexing. */
      fields: FieldSpec[];
      /** Always a record start. */
      start: number;
      end: number;
      /** Measured from the start of the file. */
      averageRecordBytes: number;
    }
  | { type: "rows"; reqId: number; localFrom: number; count: number }
  /** Read the range again and store the fields. Sent once, after indexing. */
  | { type: "storeFields" };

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
    }
  | { type: "fieldsProgress"; shard: number; bytesDone: number }
  | {
      type: "fieldsStored";
      shard: number;
      fieldBytes: number;
      wasmBytes: number;
      /** Per field, in order. */
      missing: number[];
      /** Per field, in order: the kind each ended up stored as. */
      storedKinds: number[];
    }
  | { type: "fieldsFailed"; shard: number; message: string }
  | { type: "rows"; reqId: number; rows: ShardRow[] }
  | { type: "error"; shard: number; reqId?: number; message: string };
