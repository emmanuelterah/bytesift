# ADR-023: Counting groups values the way `==` compares them, from memory where it's exact

- **Status:** Accepted
- **Date:** 2026-12-13

## Context

Counting a field's values among a search's matches (§6.8) needs three answers: when two
values are the same value, which counts can come from memory, and what to show for numbers.

- **Sameness.** A count is only useful if clicking a value finds the rows it counted. A
  search's `==` compares numbers as numbers, so `500`, `"500"` and `5e2` are equal to it.
  Grouping by the text as written would show three values that one click merges into one.
- **Memory.** The kept columns don't all hold the value as written. A text column keeps the
  decoded text exactly. A small-number column keeps the number exactly. A 32-bit float column
  is exact only in blocks with no rounded values. A level column keeps the level, and the text
  only when every value at that level was written the same way. A time column keeps
  milliseconds, not the text. Values a column couldn't store leave a missing marker behind.
- **Numbers.** §6.8 planned smallest, largest and average *instead of* values for number fields.
  But status codes are numbers, and "errors by status" is the count people want most.

## Decision

- **A value that reads as a number is that number;** any other value is its decoded text. That's
  the rule `==` uses, so a counted value and the search for it agree. A record without the field
  counts as missing, and its search is `NOT field EXISTS`.
- **Memory counts what it holds exactly, and the rest is read.** Each kept row counts from memory
  if its value is stored exactly: text and small numbers always; floats in blocks without
  rounding; levels spelled one way. Missing rows count as missing, unless their block marks the
  column as having values it couldn't store. Every other row, and every row of a field that isn't
  kept or is a time, has its record read, by the same reads a search uses.
- **Numbers get both:** the most common values, and the smallest, largest and average. The panel
  shows the three figures only when at least half the rows with the field hold a number, so ids
  that happen to be digits don't produce a meaningless average.
- **Each shard counts at most 100,000 distinct values.** Rows past that are added up as
  uncounted, and the panel says the counts are partial. Shards send every value they counted;
  the coordinator adds them up and keeps the 20 most common, with the rest as other.
- **A shard runs one search or count at a time.** A count replaces nothing that's running: the
  coordinator refuses to count while a search runs, and a new search stops a count.

## Consequences

- Clicking a value finds exactly the rows counted for it, for numbers and text alike.
- Values that read as times are grouped by their text, although `==` compares them as times; a
  click can then find a few more rows than were counted. It's rare, and documented in §6.8.
- A kept field is usually counted in milliseconds; a field that isn't kept costs a read of its
  matches' records, with the progress line a search has.
- The engine's counts are checked against the baseline by `npm run check-baseline`, every value
  of 222 counts across the six test files, including partial counts past the limit.
