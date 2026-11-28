/// <reference lib="webworker" />
/**
 * A read worker for the speed test. Reads a byte range of a file with one of
 * three browser methods and reports how many bytes it got. It can also copy a
 * file into the browser's private storage, so reading from there can be timed
 * too. Timing is done by the page, around the whole request.
 */
import type { BenchReply, BenchRequest, ReadMethod } from "../protocol/bench";

/** Longest wait for the lock on the speed test's stored copy. */
const COPY_LOCK_TIMEOUT_MS = 60_000;

/** Sends `reply` to the speed-test page. */
const send = (reply: BenchReply) => postMessage(reply);

/**
 * Handles one request and always replies once: with a result, "unsupported"
 * if this browser lacks the method, or an error.
 */
onmessage = async (event: MessageEvent<BenchRequest>) => {
  const request = event.data;
  try {
    if (request.type === "read") {
      if (request.method === "filereadersync" && typeof FileReaderSync === "undefined") {
        send({ type: "unsupported", id: request.id, reason: "FileReaderSync is not available" });
        return;
      }
      const { bytes, checksum } = await readRange(request);
      send({ type: "read", id: request.id, bytes, checksum });
    } else if (request.type === "copy") {
      send({ type: "copied", id: request.id, copy: await copyToStorage(request) });
    } else {
      await removeCopy(request.storageName);
      send({ type: "removed", id: request.id });
    }
  } catch (err) {
    send({
      type: "error",
      id: request.id,
      message: err instanceof Error ? err.message : String(err),
    });
  }
};

/**
 * Reads bytes `start` to `end` of `file`, `chunkBytes` at a time, with
 * `method`. Returns the byte count and a checksum of one byte per chunk.
 */
async function readRange(request: {
  file: File;
  method: ReadMethod;
  start: number;
  end: number;
  chunkBytes: number;
}): Promise<{ bytes: number; checksum: number }> {
  const { file, method, start, end, chunkBytes } = request;
  let bytes = 0;
  let checksum = 0;
  /** Counts one piece of read data. */
  const take = (piece: Uint8Array) => {
    bytes += piece.length;
    if (piece.length > 0) checksum = (checksum * 31 + piece[0]!) >>> 0;
  };

  if (method === "stream") {
    // One stream for the whole range; the browser chooses the piece sizes.
    const reader = file.slice(start, end).stream().getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      take(value);
    }
    return { bytes, checksum };
  }

  const syncReader = method === "filereadersync" ? new FileReaderSync() : null;
  for (let pos = start; pos < end; pos += chunkBytes) {
    const slice = file.slice(pos, Math.min(pos + chunkBytes, end));
    const buffer = syncReader ? syncReader.readAsArrayBuffer(slice) : await slice.arrayBuffer();
    take(new Uint8Array(buffer));
  }
  return { bytes, checksum };
}

/**
 * Copies `file` into the browser's private storage as `storageName` and
 * returns the copy. Writers take a named lock and the data is flushed before
 * the copy is used. A failed copy is removed.
 */
async function copyToStorage(request: { file: File; storageName: string }): Promise<File> {
  const { file, storageName } = request;
  const timeout = AbortSignal.timeout(COPY_LOCK_TIMEOUT_MS);
  return navigator.locks.request(`bytesift:${storageName}`, { signal: timeout }, async () => {
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle(storageName, { create: true });
    const access = await handle.createSyncAccessHandle();
    try {
      access.truncate(0);
      const reader = file.stream().getReader();
      let written = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        written += access.write(value, { at: written });
      }
      access.flush();
    } catch (err) {
      access.close();
      await root.removeEntry(storageName).catch(() => {
        /* Already gone: nothing left to clean up. */
      });
      throw err;
    }
    access.close();
    return handle.getFile();
  });
}

/** Deletes the speed test's stored copy named `storageName`, if it exists. */
async function removeCopy(storageName: string): Promise<void> {
  const root = await navigator.storage.getDirectory();
  await root.removeEntry(storageName).catch((err: unknown) => {
    // A copy that was never made is fine; anything else is a real failure.
    if (!(err instanceof DOMException && err.name === "NotFoundError")) throw err;
  });
}
