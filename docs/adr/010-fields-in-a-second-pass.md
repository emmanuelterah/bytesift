# ADR-010: Fields are filled in a second pass

- **Status:** Accepted
- **Date:** 2026-11-29

## Context

Reading fields costs about twenty times as much per byte as finding where records end. Doing
both in one pass made opening four times slower: in Chrome on 8 cores, a 500 MB CSV took 1.5
seconds before it could be scrolled, against 0.37 seconds for the index alone.

## Decision

Each shard indexes its slice first, and the file can be scrolled as soon as every shard
finishes. Then each shard reads its slice again and stores the kept fields, still answering
requests for rows between pieces of the file.

## Consequences

- A 2 GB file can be scrolled after about one second in Chrome and Edge, with its fields ready
  about four and a half seconds later (§13.2).
- The file is read twice, which costs a little more in total.
- Level colours, the field picker and searching wait for the second pass; rows fetched before it
  finished are fetched again.
