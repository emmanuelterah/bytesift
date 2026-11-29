# ADR-008: The log view does its own scrolling

- **Status:** Accepted
- **Date:** 2026-11-28

## Context

Browsers limit how tall an element can be, to roughly 17 to 33 million pixels. Twenty million
lines at 22 pixels each would need 440 million, so the browser's own scrolling can't reach the
end of a large file.

## Decision

The log view keeps a small set of row elements and reuses them as you move. Its position is a
line number, not a pixel offset, and bytesift draws the scrollbar itself. Every row is one line
tall, whatever the record holds.

## Consequences

- The view behaves the same for a hundred lines or a hundred million.
- Scrolling a 2 GB file missed no frames at 60 Hz, with bytesift's own work at 0.5 ms a frame
  (§13.2).
- Keyboard, wheel and scrollbar handling are bytesift's own code, not the browser's.
- A record is read in full in the details panel, not by growing its row (§8.3).
