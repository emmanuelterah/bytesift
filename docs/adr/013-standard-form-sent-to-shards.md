# ADR-013: Searches reach the shards as their standard form

- **Status:** Accepted
- **Date:** 2026-11-29

## Context

The coordinator reads and checks each search once, and every shard needs it too. It could
send a separate binary form of the search tree, but then two encodings would have to agree.

## Decision

The tidied search is written back out as text, its standard form, and that text is what the
coordinator sends. Each shard reads it again with the same reader.

## Consequences

- There is one reader to keep correct; reading again takes microseconds.
- Two searches that mean the same thing have the same standard form, which is how a remembered
  search is recognised for reuse and narrowing (§6.4).
- The standard form has to read back to the same search exactly, which the reader's tests check.
