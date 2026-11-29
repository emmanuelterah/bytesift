# ADR-019: One design system in two appearances, graphite and porcelain

- **Status:** Accepted
- **Date:** 2026-11-29

## Context

The first screen was built to work, not to be read. A wall of eleven same-looking badges with
all-caps labels competed with the log for attention. The histogram had no axes, gridlines or
times; on ordinary traffic it was a row of identical blue bars, with errors a red sliver too thin
to see. Rows were raw text, though the most useful fields were already in memory. And the
palette, near-black with one sky-blue accent, is the look generated tools fall into by default.

I wanted bytesift to feel like a well-made instrument: calm in front of something enormous,
with every part earning its place, the way Apple's own apps feel. The interface rules I work
to are in a skill I keep for this; this record holds the choices that set the system.

## Decision

- **Two appearances, graphite and porcelain,** that follow the system's light or dark setting
  unless one is chosen in the top bar. Every colour is a token in `web/src/index.css`, written
  in hex, so nothing depends on colour features newer than the browser minimums (ADR-018).
- **Colour is kept for meaning.** Jade marks a search's matches, the main action and focus: the
  find left in the pan. Warnings, errors and fatal records get their own colours; trace, debug
  and info stay neutral. Every level is also a word.
- **Type:** the system's own font for the interface (San Francisco on a Mac, Segoe UI on
  Windows), which costs nothing to load. Log text in IBM Plex Mono, bundled with the app under
  its open licence (`web/src/fonts`), latin only, about 15 KB per weight: two weights.
- **Shape and space:** a 4-pixel grid, 24-pixel page margins, panels with 14-pixel corners and
  10-pixel corners nested inside them, capsules for buttons.
- **The badges move one step away,** into File details. The top bar keeps the file in one line
  and the privacy line, "Nothing has left this tab".
- **The histogram becomes a timeline:** gridlines at round counts, ticks at round times, errors
  in a lane on their own scale, a search's matches on their own scale with the file's shape
  behind them as an outline, and a line saying what's under the pointer (§6.7).
- **Kept fields become columns,** then the record as written. The record inspector sits beside
  the rows rather than under them.
- **One defining moment:** when a search finishes, the bars move from the file's counts to the
  matches' with a spring. Other motion only answers a press or a panel arriving.
- **Floating panels are translucent** and turn solid under reduced transparency or more
  contrast. In-flow panels are solid: there is nothing behind them to see through.

## Consequences

- Each row has several times the cells it had, so each row's cells are written by one update
  that changes only what differs, and each row is laid out on its own. On the two-core test
  machine, scrolling the 2 GB file costs bytesift 0.9 ms a frame at the 95th percentile in
  Chromium, against 2.6 ms for the old screen, with no slow frames in Chromium or Firefox.
- The bundled typeface is the app's only font file. It loads from the app's own address, so
  the security policy and the privacy line are unchanged.
- Tailwind's own palette is no longer used by the app's screens, so their colours no longer
  depend on `oklch()`.
- Records written before this one still describe the stats bar and its badges. They are kept
  as written; this record replaces that part of them.
