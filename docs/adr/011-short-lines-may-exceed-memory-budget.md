# ADR-011: Files of very short lines may go over the memory budget

- **Status:** Accepted
- **Date:** 2026-11-29

## Context

The target is about 150 MB for 1 GB of typical logs. Kept fields cost per record, so a file of
very short lines has more records per gigabyte. With seven fields at 16 bytes a record, 1 GB of
compact CSV comes to about 156 MB.

## Decision

I let such files go a little over the budget rather than keep fewer fields automatically. The
Stored fields badge shows what the kept fields cost, and the field picker lets anyone drop the
ones they don't need.

## Consequences

- Typical logs, at 180 bytes a line, stay at about 120 MB for 1 GB.
- Searches never get slower without saying why, as they would if bytesift dropped fields on its
  own.
- The memory figure for very short lines has to be stated next to the budget (§5.3).
