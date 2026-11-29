/**
 * Messages between the page, the coordinator and the shards. All three import
 * these types, so a change is type-checked on every side. This is the built
 * part of the protocol in docs/ARCHITECTURE.md.
 */

/** The formats the engine recognises. */
export type Format = "jsonl" | "logfmt" | "csv" | "text";

/** One record, ready to display. */
export interface RowView {
  /** In the whole file, from 0. */
  row: number;
  /** Cut to {@link ROW_TEXT_LIMIT} characters. */
  text: string;
  /** `text` is shorter than the record. */
  truncated: boolean;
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
  /** All shards' engine instances. */
  wasmBytes: number;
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
      /** Always a record start. */
      start: number;
      end: number;
      /** Measured from the start of the file. */
      averageRecordBytes: number;
    }
  | { type: "rows"; reqId: number; localFrom: number; count: number };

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
  | { type: "rows"; reqId: number; rows: { text: string; truncated: boolean }[] }
  | { type: "error"; shard: number; reqId?: number; message: string };
