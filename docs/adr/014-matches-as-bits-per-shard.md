# ADR-014: Each shard keeps its matches as one bit per row

- **Status:** Accepted
- **Date:** 2026-11-29

## Context

A search can match millions of rows. The first plan was compressed sets of row numbers
(roaring bitmaps), merged in one place for paging and the histogram. Merging millions of row
numbers across shards would be slow, and the reads a search plans are per stretch of 64
records anyway (ADR-003).

## Decision

Each shard keeps its own matches as one bit per row, 64 rows to a word. To show position N of
the results, the coordinator counts the matches of the shards before the one that holds it.
Coordinator and shards keep the last eight searches, so repeating one shows its results at
once, and narrowing one only checks its matches.

## Consequences

- Nothing ever merges millions of row numbers.
- One word says whether a stretch of 64 records needs reading at all.
- A result costs one bit per row of the shard, whatever it matches: about 1.5 MB per kept search
  for 12 million rows.
- The `roaring` dependency was never added.
