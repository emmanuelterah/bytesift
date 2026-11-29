# ADR-012: A hand-written search reader

- **Status:** Accepted
- **Date:** 2026-11-29

## Context

A search with a mistake in it should point at the exact word and say what's wrong in plain
words. I built the same part of the grammar three times, with `nom`, with `winnow` and by hand,
and gave each the same ten broken searches.

## Decision

The search reader is written by hand: a tokenizer, then a recursive-descent reader that
follows the grammar in Appendix A, then a tidying step into a standard form (§6.2).

## Consequences

- Only the hand-written reader pointed at the exact word every time with a plain message. The
  libraries gave a position with a generic or internal message, and one quietly read `12xs` as
  the number 12 and the word "xs".
- It compiled the smallest and needs no dependency.
- Its correctness rests on its own tests: thousands of generated searches read back from their
  standard form unchanged, and any input gives either a search or an error inside the text.
