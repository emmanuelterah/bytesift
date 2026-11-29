# ADR-016: Answers are checked against an independent TypeScript version

- **Status:** Accepted
- **Date:** 2026-11-29

## Context

bytesift answers from memory, from quick byte checks and from planned reads, across shards.
Each shortcut is a place a wrong answer could hide, and tests written alongside the code tend to
share its blind spots.

## Decision

A plain TypeScript version of searching, in `web/src/baseline/`, is written from the rules in
§6.3 and Appendix A, never translated from the Rust. It reads every record the straightforward
way. The gate, `npm run check-baseline`, runs each search through both and compares the
matching rows. M3 was not done until every search agreed on every test file.

## Consequences

- All 1,071 searches agreed on six files, about 32 million rows compared (§13.3).
- Breaking one rule in the engine on purpose was caught.
- Any change to what a search matches must change the rules, the engine and the baseline
  together.
- The gate runs through the command line, so the browser itself is checked separately, and gzip
  is not covered by it (§13.3).
