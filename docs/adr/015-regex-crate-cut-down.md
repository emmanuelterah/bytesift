# ADR-015: The regex crate, cut down, over regex-lite

- **Status:** Accepted
- **Date:** 2026-11-29

## Context

Pattern search has to run in linear time whatever the pattern, so a crafted pattern can't hang
a tab. Both `regex` and `regex-lite` promise that. On a million generated log lines,
`regex-lite` added 41 KB to the browser engine, gzipped, against 255 KB, but it was over 100
times slower on unanchored patterns: 36 seconds for `time.?out` over 12 million lines.

## Decision

bytesift uses `regex`, built with only its literal search and lazy DFA and without Unicode
tables, matching bytes in ASCII mode. Each pattern may compile to at most 512 KB, with a
matching cache of at most 256 KB, and a search may have at most 16 patterns.

## Consequences

- The cut-down crate saves 112 KB gzipped against the full one and stays within about 25% of its
  speed. Without the lazy DFA, some patterns were over 100 times slower.
- `\d`, `\w`, `\s` and `(?i)` cover ASCII only, the same as `ICONTAINS` (§6.3).
- Memory for patterns stays bounded across shards.
