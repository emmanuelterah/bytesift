/**
 * Messages between the speed-test page and its read workers. The speed test
 * measures how fast the browser can read a local file, which caps how fast
 * bytesift can ever index or search one.
 */

/** Ways a worker can read part of a file. */
export type ReadMethod = "slice-arrayBuffer" | "stream" | "filereadersync";

/** Every read method, in the order they are tested. */
export const READ_METHODS: readonly ReadMethod[] = [
  "slice-arrayBuffer",
  "stream",
  "filereadersync",
];

/** A request from the speed-test page to one read worker. */
export type BenchRequest =
  | {
      type: "read";
      id: number;
      file: File;
      method: ReadMethod;
      /** First byte to read. */
      start: number;
      /** Byte just past the last one to read. */
      end: number;
      chunkBytes: number;
    }
  | { type: "copy"; id: number; file: File; storageName: string }
  | { type: "removeCopy"; id: number; storageName: string };

/** A read worker's reply. Every request gets exactly one, with its `id`. */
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
