# ADR-007: Shards index by streaming; the screen reads slices

- **Status:** Accepted
- **Date:** 2026-11-28

## Context

Workers can read a file three ways: as one stream, in slices, or with the older
`FileReaderSync`. The M1 speed test measured all three on a 1 GB file, with 8 workers, against
a native tool at 2,223 MB/s.

## Decision

Shards read their slice as a stream when indexing and storing fields. Fetching rows for the
screen uses `slice().arrayBuffer()`, which suits small reads at scattered positions.

## Consequences

- Streams reached 2,175 MB/s in Chrome (98% of native) and 1,967 MB/s in Edge, against 1,341 and
  729 MB/s for 4 MB slices. They were steadier too (§13.1).
- Through the app, indexing got faster in every engine tested: 582 to 979 MB/s in Chromium, 338
  to 452 MB/s in Firefox, 384 to 399 MB/s in WebKit.
- A shard checks that the stream gave exactly its slice's length, so a file that changes while
  being read stops with a clear error.
