# ADR-018: Browser minimums: Chrome and Edge 108, Firefox 114, Safari 16.4

- **Status:** Accepted
- **Date:** 2026-11-28

## Context

bytesift relies on WebAssembly SIMD, module workers, built-in gzip decompression, synchronous
private-storage writes from a worker, and named locks. I checked the first version of each
browser to support each one.

## Decision

The minimums are Chrome and Edge 108, Firefox 114 and Safari 16.4. Chrome offered the
private-storage write handle from version 102, but until 108 some of its calls were
asynchronous; bytesift calls them synchronously, as the final standard says, so on 102 to 107 a
write could be marked complete before it was.

## Consequences

- bytesift uses only features all four browsers have (§10).
- Starting shards from inside a worker has reported problems in older Safari versions, so 16.4 is
  the minimum for the features, not yet a promise for the whole app.
- Shared memory, Chrome's own file-picker API and GPU computing are left out; phones aren't
  supported in the first release.
