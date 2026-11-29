/**
 * Messages between the speed-test page and its read workers. How fast the
 * browser reads a local file caps how fast bytesift can index or search it.
 */

/** How a worker reads part of a file. */
export type ReadMethod = "slice-arrayBuffer" | "stream" | "filereadersync";

/** In test order. */
export const READ_METHODS: readonly ReadMethod[] = [
  "slice-arrayBuffer",
  "stream",
  "filereadersync",
];

/** From the speed-test page to one read worker. */
export type BenchRequest =
  | {
      type: "read";
      id: number;
      file: File;
      method: ReadMethod;
      start: number;
      end: number;
      chunkBytes: number;
    }
  | { type: "copy"; id: number; file: File; storageName: string }
  | { type: "removeCopy"; id: number; storageName: string };

/** Exactly one per request, with its `id`. */
export type BenchReply =
  | {
      type: "read";
      id: number;
      bytes: number;
      /** Folds in one byte per chunk, so no read can be skipped as unused. */
      checksum: number;
    }
  | { type: "copied"; id: number; copy: File }
  | { type: "removed"; id: number }
  | { type: "unsupported"; id: number; reason: string }
  | { type: "error"; id: number; message: string };
