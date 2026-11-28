/**
 * Messages exchanged between the page, the coordinator worker and the shard
 * workers. Every side imports these types, so a change here is checked on all
 * three. This is the part of the full protocol in docs/ARCHITECTURE.md that is
 * built so far.
 */

/** The log formats the engine recognises. */
export type Format = "jsonl" | "logfmt" | "csv" | "text";

/** One log line, ready to display. */
export interface RowView {
  /** Line number in the whole file, counting from 0. */
  row: number;
  /** The line's text, cut to {@link ROW_TEXT_LIMIT} characters. */
  text: string;
  /** True if `text` is shorter than the real line. */
  truncated: boolean;
}

/** Most characters of one line sent to the page. */
export const ROW_TEXT_LIMIT = 16 * 1024;
/** Most lines returned by one `rows` request. */
export const MAX_ROWS_PER_REQUEST = 200;

// ---------- page -> coordinator ----------

/** A request from the page. The reply carries the same `id`. */
export type UiRequest =
  | { id: number; type: "open"; file: File }
  | { id: number; type: "rows"; from: number; count: number }
  | { id: number; type: "close" };

// ---------- coordinator -> page ----------

/** Facts about an opened file. */
export interface OpenedInfo {
  /** The file's name, as chosen by the user. */
  name: string;
  /** Bytes indexed: the unpacked size for gzip files. */
  size: number;
  /** The gzip file's own size, if the file was gzipped. */
  compressedSize?: number;
  format: Format;
  /** Records found in the whole file. */
  rows: number;
  /** Shard workers used. */
  shards: number;
  /** Time spent indexing, in milliseconds. */
  indexMs: number;
  /** Memory used by all shards' indexes, in bytes. */
  indexBytes: number;
  /** Memory reserved by all shards' engine instances, in bytes. */
  wasmBytes: number;
}

/** A message from the coordinator: a reply with a request `id`, or progress. */
export type UiEvent =
  | {
      type: "progress";
      phase: "decompress" | "index";
      bytesDone: number;
      /** 0 while unpacking, when the final size is not known yet. */
      bytesTotal: number;
      mbPerSec: number;
    }
  | { type: "opened"; id: number; info: OpenedInfo }
  | { type: "rows"; id: number; from: number; rows: RowView[] }
  | { type: "error"; id: number; message: string; superseded?: boolean };

// ---------- coordinator -> shard ----------

/** A request from the coordinator to one shard. */
export type ShardRequest =
  | {
      type: "init";
      shard: number;
      /** The compiled engine, shared so it is compiled only once. */
      module: WebAssembly.Module;
      file: File;
      /** First byte of this shard's range: always the start of a record. */
      start: number;
      /** Byte just past the end of this shard's range. */
      end: number;
      /** Average record length in bytes, measured from the start of the file. */
      averageRecordBytes: number;
    }
  | { type: "rows"; reqId: number; localFrom: number; count: number };

// ---------- shard -> coordinator ----------

/** A message from a shard to the coordinator. */
export type ShardEvent =
  | { type: "progress"; shard: number; bytesDone: number }
  | {
      type: "indexed";
      shard: number;
      records: number;
      indexBytes: number;
      wasmBytes: number;
    }
  | { type: "rows"; reqId: number; rows: { text: string; truncated: boolean }[] }
  | { type: "error"; shard: number; reqId?: number; message: string };
