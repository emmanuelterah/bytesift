/**
 * Typed messages between the UI, the coordinator worker and shard workers.
 * This is the M1 subset of the protocol in docs/ARCHITECTURE.md; query,
 * histogram and record messages arrive in M3.
 */

export type Format = "jsonl" | "logfmt" | "csv" | "text";

export interface RowView {
  /** Global row number. */
  row: number;
  text: string;
  /** True if `text` was cut at ROW_TEXT_LIMIT characters. */
  truncated: boolean;
}

export const ROW_TEXT_LIMIT = 16 * 1024;
export const MAX_ROWS_PER_REQUEST = 200;

// ---------- UI -> coordinator ----------

export type UiRequest =
  | { id: number; type: "open"; file: File }
  | { id: number; type: "rows"; from: number; count: number }
  | { id: number; type: "close" };

// ---------- coordinator -> UI ----------

export interface OpenedInfo {
  name: string;
  /** Size of the bytes actually indexed (after gunzip, if any). */
  size: number;
  compressedSize?: number;
  format: Format;
  rows: number;
  shards: number;
  indexMs: number;
  indexBytes: number;
  wasmBytes: number;
}

export type UiEvent =
  | {
      type: "progress";
      phase: "decompress" | "index";
      bytesDone: number;
      bytesTotal: number;
      mbPerSec: number;
    }
  | { type: "opened"; id: number; info: OpenedInfo }
  | { type: "rows"; id: number; from: number; rows: RowView[] }
  | { type: "error"; id: number; message: string };

// ---------- coordinator -> shard ----------

export type ShardRequest =
  | {
      type: "init";
      shard: number;
      module: WebAssembly.Module;
      file: File;
      start: number;
      end: number;
      estimatedRecords: number;
    }
  | { type: "rows"; reqId: number; localFrom: number; count: number };

// ---------- shard -> coordinator ----------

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
