# ADR-020: A page each for the lines, the timeline and the file

- **Status:** Accepted
- **Date:** 2026-11-29

## Context

After ADR-019, the search field, the timeline and the log table shared one screen. On a laptop
window of 1024 by 768 pixels that left the table about nine rows, and the timeline had to shrink
to fit; neither part had the room to be read comfortably. The file's details sat in a small
floating panel.

## Decision

An open file has three pages, chosen with a segmented control in the top bar:

- **Lines:** the log table, with the record inspector beside it;
- **Timeline:** the chart, as tall as the window allows;
- **File:** what bytesift knows about the file and what it costs, the kept fields, and the
  scroll test and speed test.

The search field sits above Lines and Timeline, since one search drives both. Each page stays
in place while hidden, so switching keeps the scroll position, the selection and the open
record. The address's hash names the page, so the browser's Back button moves between them;
changing the hash loads nothing. The arrow keys move between pages, and `/` goes to the search
field from any of them.

## Consequences

- At 1024 by 768 the table shows about 21 rows instead of 9, and the chart gets the whole page.
- Seeing a spike and reading its lines takes one more step. The timeline's "Show the matching
  lines" button is that step, and the search it ran is already shown on Lines.
- More rows on screen made scrolling's cost matter more. Profiling found the scrollbar reading
  its track's size on every step, which made the browser lay out the page each time; it now
  uses the view's height, kept from the last resize. Cells keep their text nodes and are only
  written when they change. Timed in the page, a one-line scroll step now takes about 0.2 ms
  with 27 rows on screen, against about 0.8 ms for the screen before ADR-019 with 26.
- ADR-019's figures of 0.9 ms against 2.6 ms came from the scroll test on the two-core test
  machine, where the page competes with the workers for the cores and the figure swings by
  several times between runs. The in-page timing above replaces them.
