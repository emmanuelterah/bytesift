/// <reference lib="webworker" />
/**
 * A speed-test read worker: reads a byte range with one of three browser
 * methods, or copies the file into private storage so that can be timed too.
 * The page does the timing, around the whole request.
 */
import type { BenchReply, BenchRequest, ReadMethod } from "../protocol/bench";

const COPY_LOCK_TIMEOUT_MS = 60_000;

const send = (reply: BenchReply) => postMessage(reply);

/** Replies exactly once: a result, "unsupported" or an error. */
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

/** Returns the bytes read and a checksum of one byte per chunk. */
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
  const take = (piece: Uint8Array) => {
    bytes += piece.length;
    if (piece.length > 0) checksum = (checksum * 31 + piece[0]!) >>> 0;
  };

  if (method === "stream") {
    // The browser chooses the piece sizes.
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
 * Copies `file` into private storage under a named lock, flushing before the
 * copy is used. A failed copy is removed.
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

/** A copy that doesn't exist is not an error. */
async function removeCopy(storageName: string): Promise<void> {
  const root = await navigator.storage.getDirectory();
  await root.removeEntry(storageName).catch((err: unknown) => {
    if (!(err instanceof DOMException && err.name === "NotFoundError")) throw err;
  });
}
