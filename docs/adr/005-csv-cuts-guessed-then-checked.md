# ADR-005: CSV cuts are guessed, then checked

- **Status:** Accepted
- **Date:** 2026-11-29

## Context

A shard that starts halfway through a CSV file can't tell whether it has landed inside a
quoted value. Knowing for certain means counting every quote from the start of the file, which
would make every shard wait for one full read before starting.

## Decision

The coordinator guesses each cut from the quotes around it, and every shard starts at once.
While indexing, each shard counts its quotes. Afterwards the coordinator adds the counts up in
order: a cut is right exactly when an even number of quotes comes before it. A wrong cut is
moved to the next real record start, and only the shards next to it index again. §4.2 has the
details.

## Consequences

- The result is exact either way; a bad guess only costs time.
- On valid CSV the guess is wrong only when the 64 KB around a cut sits inside one long quoted
  value. On a 64 MB test file built to provoke that, one cut moved and the file still opened in
  about 0.2 s.
- The number of moved cuts is reported when a file opens, so a file that keeps fooling the guess
  shows up (§14).
