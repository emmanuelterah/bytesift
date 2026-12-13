/// <reference lib="webworker" />
/**
 * What bytesift keeps in the browser's private storage: unpacked copies of
 * gzip files and the saved indexes of files someone chose to remember. Only
 * the coordinator uses it.
 *
 * Everything here follows the rules for stored data: each item is written
 * under a named lock with a time limit, flushed, and only then given its
 * "complete" marker; it is used only if the marker checks out; deleting
 * takes the same lock and removes the marker first.
 */
import type { StoredItem } from "../protocol/messages";

/** For another tab to finish writing the same item. */
export const LOCK_TIMEOUT_MS = 10 * 60 * 1000;
/** Names of unpacked copies start with this; their markers add `.complete`. */
const UNPACKED_PREFIX = "unpacked-";
/** Saved indexes are folders whose names start with this. */
const INDEX_PREFIX = "index-";
/** Inside a saved index's folder, written last. */
const INDEX_MARKER = "complete";
const INDEX_META = "meta.json";
/** Bump when what's written around the engine's bytes changes. */
const INDEX_LAYOUT = 1;
/** Bytes hashed at each end of a file to recognise it. */
const FINGERPRINT_BYTES = 64 * 1024;

/** The browser's private storage, or an error saying why it can't be had. */
export async function storageRoot(purpose: string): Promise<FileSystemDirectoryHandle> {
  return navigator.storage.getDirectory().catch((err: unknown) => {
    // Private browsing and some embedded browsers refuse storage outright.
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`This browser won't give bytesift private storage, ${purpose}. (${reason})`);
  });
}

/** A file's own details, safe to use in a storage name. */
function label(file: File): string {
  return `${file.size}-${file.lastModified}-${file.name.replace(/[^\w.-]/g, "_")}`;
}

/** Where an unpacked copy of `gz` is kept. */
export function unpackedKey(gz: File): string {
  return `${UNPACKED_PREFIX}${label(gz)}`;
}

/** Where the saved index of `original` (as chosen, before any unpacking) is kept. */
export function indexKey(original: File): string {
  return `${INDEX_PREFIX}${label(original)}`;
}

/**
 * Runs `work` holding the lock on `key`, shared or alone, giving up after
 * {@link LOCK_TIMEOUT_MS} with an error naming `what`.
 */
export async function withLock<T>(
  key: string,
  mode: LockMode,
  what: string,
  work: () => Promise<T>,
): Promise<T> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), LOCK_TIMEOUT_MS);
  try {
    const options = { mode, signal: timeout.signal };
    return await navigator.locks.request(`bytesift:${key}`, options, () => {
      clearTimeout(timer);
      return work();
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new Error(
        `Another tab has been busy with ${what} for over ten minutes. ` +
          "Close other bytesift tabs and try again.",
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Writes `parts` to `file` in `dir` as one file, flushed. */
async function writeFile(
  dir: FileSystemDirectoryHandle,
  name: string,
  parts: Uint8Array[],
): Promise<number> {
  const handle = await dir.getFileHandle(name, { create: true });
  // A sync access handle, as for unpacked copies: every target browser has it.
  const access = await handle.createSyncAccessHandle();
  let written = 0;
  try {
    access.truncate(0);
    for (const part of parts) written += access.write(part, { at: written });
    access.flush();
  } finally {
    access.close();
  }
  return written;
}

/**
 * A short fingerprint of `file`'s content: its size and a hash of its first
 * and last 64 KB, so a file changed in place with the same name, size and
 * time isn't mistaken for the one saved.
 */
export async function fingerprint(file: File): Promise<string> {
  const head = new Uint8Array(await file.slice(0, FINGERPRINT_BYTES).arrayBuffer());
  const tail = new Uint8Array(
    await file.slice(Math.max(0, file.size - FINGERPRINT_BYTES)).arrayBuffer(),
  );
  // Two 32-bit FNV-1a hashes with different starts, for 64 bits in all.
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (const part of [head, tail]) {
    for (const byte of part) {
      a = Math.imul(a ^ byte, 0x01000193) >>> 0;
      b = Math.imul(b ^ byte, 0x5bd1e995) >>> 0;
    }
  }
  return `${file.size}:${a.toString(16)}:${b.toString(16)}`;
}

/** What a saved index records besides each shard's bytes. */
export interface SavedMeta {
  /** The file as chosen, before any unpacking. */
  name: string;
  /** The file indexed: the unpacked copy, for gzip. */
  fingerprint: string;
  format: string;
  header: string | null;
  candidates: unknown[];
  sampled: number;
  /** The fields stored, as candidates, in stored order. */
  kept: number[];
  timestamp: string | null;
  fields: unknown[];
  /** Each shard's byte range and records, in file order. */
  slices: [number, number][];
  records: number[];
  savedAt: number;
}

/** A saved index, read whole. */
export interface SavedIndex {
  meta: SavedMeta;
  /** One per shard, in file order. */
  shards: ArrayBuffer[];
}

/** What the marker of a saved index holds. */
interface IndexMarker {
  layout: number;
  engine: number;
  metaBytes: number;
  shardBytes: number[];
}

/**
 * Saves `shards` and `meta` as the index of `original`, replacing any saved
 * before. Checks there is room first. Returns the bytes written.
 */
export async function saveIndex(
  original: File,
  engineVersion: number,
  meta: SavedMeta,
  shards: Uint8Array[],
): Promise<number> {
  const root = await storageRoot(`which it needs to remember ${original.name}`);
  const key = indexKey(original);
  const metaBytes = new TextEncoder().encode(JSON.stringify(meta));
  const total = metaBytes.length + shards.reduce((sum, s) => sum + s.length, 0);
  const { usage = 0, quota = Number.POSITIVE_INFINITY } = await navigator.storage.estimate();
  if (quota - usage < total) {
    const free = ((quota - usage) / 1048576).toFixed(0);
    const needed = (total / 1048576).toFixed(0);
    throw new Error(
      `Not enough browser storage to remember ${original.name}: ${free} MB free, ` +
        `${needed} MB needed. Delete something under Stored in this browser and try again.`,
    );
  }
  return withLock(key, "exclusive", `remembering ${original.name}`, async () => {
    const dir = await root.getDirectoryHandle(key, { create: true });
    // First, so a crash mid-write never leaves a marker behind.
    await dir.removeEntry(INDEX_MARKER).catch(() => {
      /* No old marker: nothing to remove. */
    });
    try {
      const shardBytes: number[] = [];
      for (const [i, bytes] of shards.entries()) {
        shardBytes.push(await writeFile(dir, `shard-${i}.bin`, [bytes]));
      }
      const written = await writeFile(dir, INDEX_META, [metaBytes]);
      const marker: IndexMarker = {
        layout: INDEX_LAYOUT,
        engine: engineVersion,
        metaBytes: written,
        shardBytes,
      };
      await writeFile(dir, INDEX_MARKER, [new TextEncoder().encode(JSON.stringify(marker))]);
      return written + shardBytes.reduce((sum, n) => sum + n, 0);
    } catch (err) {
      await root.removeEntry(key, { recursive: true }).catch(() => {
        /* Already gone: nothing left to clean up. */
      });
      throw err;
    }
  });
}

/**
 * The saved index of `original`, if one was saved, its marker checks out,
 * and `indexed` (the file to be read: the unpacked copy, for gzip) still has
 * the content it was saved from. Null otherwise; never throws.
 */
export async function loadIndex(
  original: File,
  indexed: File,
  engineVersion: number,
): Promise<SavedIndex | null> {
  try {
    const root = await navigator.storage.getDirectory();
    const key = indexKey(original);
    const dir = await root.getDirectoryHandle(key).catch(() => null);
    if (!dir) return null;
    return await withLock(key, "shared", `reading ${original.name}'s saved index`, async () => {
      const read = async (name: string) => (await dir.getFileHandle(name)).getFile();
      const marker = JSON.parse(await (await read(INDEX_MARKER)).text()) as IndexMarker;
      if (marker.layout !== INDEX_LAYOUT || marker.engine !== engineVersion) return null;
      const metaFile = await read(INDEX_META);
      if (metaFile.size !== marker.metaBytes) return null;
      const meta = JSON.parse(await metaFile.text()) as SavedMeta;
      if (meta.fingerprint !== (await fingerprint(indexed))) return null;
      if (meta.slices.length !== marker.shardBytes.length) return null;
      const shards: ArrayBuffer[] = [];
      for (const [i, size] of marker.shardBytes.entries()) {
        const part = await read(`shard-${i}.bin`);
        if (part.size !== size) return null;
        shards.push(await part.arrayBuffer());
      }
      return { meta, shards };
    });
  } catch {
    // A missing, unreadable or half-written index means there is none to use.
    return null;
  }
}

/** Whether a saved index of `original` exists and is complete. */
export async function hasIndex(original: File): Promise<boolean> {
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(indexKey(original));
    await dir.getFileHandle(INDEX_MARKER);
    return true;
  } catch {
    return false;
  }
}

/**
 * Everything stored, largest first, with `inUse` naming the items open
 * files are read from.
 */
export async function listStored(inUse: Set<string>): Promise<StoredItem[]> {
  const root = await storageRoot("so there is nothing stored");
  const items: StoredItem[] = [];
  const names: string[] = [];
  for await (const name of root.keys()) names.push(name);
  for (const name of names) {
    if (name.startsWith(UNPACKED_PREFIX) && !name.endsWith(".complete")) {
      const file = await (await root.getFileHandle(name)).getFile();
      const complete = names.includes(`${name}.complete`);
      items.push({
        key: name,
        kind: "unpacked",
        name: shownName(name, UNPACKED_PREFIX),
        bytes: file.size,
        when: file.lastModified,
        complete,
        inUse: inUse.has(name),
      });
    } else if (name.startsWith(INDEX_PREFIX)) {
      const dir = await root.getDirectoryHandle(name);
      let bytes = 0;
      let complete = false;
      let when = 0;
      let shownAs = shownName(name, INDEX_PREFIX);
      for await (const [part, handle] of dir.entries()) {
        if (handle.kind !== "file") continue;
        const file = await (handle as FileSystemFileHandle).getFile();
        bytes += file.size;
        when = Math.max(when, file.lastModified);
        if (part === INDEX_MARKER) complete = true;
        if (part === INDEX_META) {
          shownAs = ((JSON.parse(await file.text()) as SavedMeta).name ?? shownAs) || shownAs;
        }
      }
      items.push({
        key: name,
        kind: "index",
        name: shownAs,
        bytes,
        when,
        complete,
        inUse: false,
      });
    }
  }
  return items.sort((a, b) => b.bytes - a.bytes);
}

/** The file name in a storage name made by {@link label}. */
function shownName(key: string, prefix: string): string {
  return key.slice(prefix.length).replace(/^\d+-\d+-/, "");
}

/**
 * Deletes the stored item `key`, waiting for anyone writing or reading it.
 * Refuses anything that isn't bytesift's.
 */
export async function deleteStored(key: string): Promise<void> {
  const root = await storageRoot("so there is nothing to delete");
  if (key.startsWith(UNPACKED_PREFIX) && !key.endsWith(".complete")) {
    await withLock(key, "exclusive", "that unpacked copy", async () => {
      // The marker first, so a half-deleted copy is never used.
      await root.removeEntry(`${key}.complete`).catch(() => {
        /* No marker: it was never finished. */
      });
      await root.removeEntry(key).catch(() => {
        /* Already gone. */
      });
    });
  } else if (key.startsWith(INDEX_PREFIX)) {
    await withLock(key, "exclusive", "that saved index", async () => {
      const dir = await root.getDirectoryHandle(key).catch(() => null);
      await dir?.removeEntry(INDEX_MARKER).catch(() => {
        /* No marker: it was never finished. */
      });
      await root.removeEntry(key, { recursive: true }).catch(() => {
        /* Already gone. */
      });
    });
  } else {
    throw new Error("That isn't something bytesift stored.");
  }
}
