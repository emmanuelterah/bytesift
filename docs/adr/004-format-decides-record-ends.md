# ADR-004: Each file format decides where a record ends

- **Status:** Accepted
- **Date:** 2026-11-28

## Context

In JSON lines and logfmt, every line is one record. In CSV, a quoted value may contain line
breaks, so one record can span several lines. Treating every line as a record would cut those
values in half and misnumber every row after them.

## Decision

Each format brings its own rule for where a record ends: a line break for JSON lines and
logfmt, a line break outside quotes for CSV. Blank lines are never records, and a trailing
carriage return is dropped.

## Consequences

- CSV files whose values span lines are read correctly, and shown one row each, with ↵ for the
  line breaks.
- Splitting a CSV file between shards needs care, since a cut can land inside quotes (ADR-005).
