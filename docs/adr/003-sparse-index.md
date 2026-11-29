# ADR-003: A sparse index: where every 64th record starts

- **Status:** Accepted
- **Date:** 2026-11-28

## Context

Jumping to line 5,000,000 needs to know where it starts. Saving every record's position costs
16 bytes a record: 128 MB for an 8-million-line file, most of the memory budget on its own.

## Decision

Each shard saves the position of every 64th record only. To reach any other record it starts
from the nearest saved position and counts forward through the text.

## Consequences

- The index for 8 million lines is about 1 MB.
- Reaching a record means reading a few kilobytes at most, which is fast enough to fill the
  screen in the next frame (§13.2).
- A search that has to read records reads whole stretches of 64 (§6.4), so matches scattered
  through a file touch most of it.
- The code that builds the index and the code that finds records again must agree exactly on what
  a record is (§16).
