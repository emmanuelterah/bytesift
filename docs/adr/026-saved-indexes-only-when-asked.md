# ADR-026: Saved indexes, only when asked, checked before they're used

- **Status:** Accepted
- **Date:** 2026-12-13

## Context

Opening a file means reading all of it twice: once for the index, once for the kept fields. On
a 500 MB file of 2.9 million lines that took 2.4 s in headless Chrome on two cores, and a 5 GB
file takes ten times as long. People often open the same file again: after closing the tab,
or the next morning. The index and kept fields are small next to the file (44.5 MB for that
500 MB file), so keeping them in the browser's private storage would make reopening quick.

But they hold real log content: the kept fields are values from the file, such as services,
paths and status codes. Section 15 left open whether saving should be on by default, with a
way to delete, or off by default, with a way to turn it on. Keeping anything from a production
log without being asked goes against what bytesift promises: that a file stays where it is.

A saved index is also only useful if it's right. The file can change, the format of the saved
bytes can change between versions, and a write can be cut short by a closed tab.

## Decision

- **Nothing is saved unless someone asks.** The File page has "Remember this file" (or "these
  files"); it saves each open file's index and kept fields. "Forget this file" deletes them.
  The sample outage, which is made afresh each time, can't be remembered.
- **A storage panel lists everything kept**, on the File page: each saved index and each
  unpacked gzip copy, with its size and date, a button to delete it, and one to delete all.
  An unpacked copy an open file is read from can't be deleted until the file is closed.
- **The core turns a shard into bytes and back** (`bytesift_core::saved`): the index, then
  every kept column, its missing markers and statistics, then the block summaries. The bytes
  start with a tag and a version and end with a checksum. Restoring refuses, rather than
  half-reads, bytes of another version, bytes that fail the checksum, and lengths larger than
  the bytes left, so damaged bytes can't ask for huge memory.
- **A saved index is found by the file's name, size and modification time,** as unpacked
  copies are, and is used only if a hash of the file's first and last 64 KB still matches.
- **It's written as stored data must be (AGENTS.md):** under a named lock with a time limit,
  each shard's bytes, then the file's details, each flushed, then a "complete" marker listing
  every part's size. It's read under the same lock, shared, and used only if the marker, the
  sizes, both versions and the hash check out. Deleting takes the lock and removes the marker
  first.
- **Reopening restores each shard instead of reading its slice,** with the same slices, the
  fields as they were, and the same answers. A saved index that won't restore is deleted and
  the file is read as usual.
- **A remembered file stays up to date:** choosing other fields saves it again with them.

## Consequences

- Reopening that 500 MB file took 0.4 s instead of 2.4 s: 139 ms to restore its two shards.
  Searches give the same matches as before; the browser check (ADR-028) remembers a file,
  reloads, and compares every search with the baseline in all three engines.
- Restoring copies the saved bytes into each shard's engine before building the columns, so
  the engine reserves memory for both: 91.9 MB instead of 51.8 MB for that file. The extra is
  reused by later work but never given back. Restoring a column at a time would avoid it.
- Saving needs room for the whole index at once, in memory and in storage, and refuses with
  how much is free and how much is needed.
- Bumping `SAVED_VERSION` in the core makes every older save unused; the storage panel still
  lists them, so they can be deleted.
- Nothing is evicted automatically. Saved indexes stay until deleted, or until the browser
  clears its storage.
