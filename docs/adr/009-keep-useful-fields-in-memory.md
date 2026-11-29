# ADR-009: The most useful fields are kept in memory

- **Status:** Accepted
- **Date:** 2026-11-29

## Context

Most searches filter on a few fields: time, level, status code, latency, service. Reading
the file again for every such search would make each one as slow as the disk.

## Decision

After indexing, each shard copies up to eight fields into compact columns, chosen
automatically and changeable in the field picker: a timestamp, a level, numbers found in nearly
every record, and text with few distinct values. Records are grouped into blocks of 4,096, each
with a summary of its time range, levels and number ranges. §5 has the rules and the costs.

## Consequences

- Searches on kept fields are answered from memory in milliseconds, skipping whole blocks (§6.5).
- For typical logs the columns cost about 16 bytes a record (ADR-011).
- Memory answers must never differ from reading the file, so blocks record what they couldn't
  store exactly, and those rows are read (§6.5).
- Fields with nearly all-different values, like trace ids, aren't kept: their list would cost
  more than the file.
