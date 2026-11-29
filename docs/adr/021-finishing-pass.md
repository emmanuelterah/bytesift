# ADR-021: Headline figures, a search field that helps, and a welcome screen

- **Status:** Accepted
- **Date:** 2026-11-29

## Context

After ADR-020 each part had room, but some of it still asked the reader to do the work. The
timeline showed the shape of a file and left its meaning to be worked out bar by bar. The search
field was plain text: nothing said which words were fields, and a field's name had to be known
and typed exactly. The first screen was a large empty card with a button in it. Text columns
were all 16 characters wide, so short values left gaps and long ones were cut.

## Decision

- **Headline figures.** The timeline opens with three figures: the lines or matches and their
  share of the file, the busiest bar, and the share of errors. Bars are drawn as a soft body
  with a firm top edge, so close counts still read apart.
- **A search field that helps.** What's typed is coloured as the search reader will read it:
  field names, keywords, operators and values each in their own tone. The colours are drawn
  on a layer under a transparent input, so typing, selecting and pasting are the browser's
  own. While a field name is being typed, a list offers the fields that fit, those starting
  with what's typed first; the arrows choose and Tab completes. It's an ARIA combobox, so a
  screen reader follows it.
- **A welcome screen.** No card: the mark, one sentence on what bytesift does, the button, and
  three facts, each one something the app makes true. A file held over the page is met by a
  drop target covering all of it.
- **A mark.** A dark tile with three lines of a log, each shorter than the last, the last one
  kept in the accent. It sits beside the name in the top bar and above the welcome sentence.
- **A floating top bar.** The bar is a capsule of frosted glass with the same edges as the
  search field, its controls capsules 8 px inside it so their corners follow its own. The open
  file becomes a chip, with its format, name and line count, that opens the File page; the
  privacy line becomes a small capsule with a soft live dot.
- **Columns sized to their contents.** A text column is as wide as nine in ten of its values,
  between 6 and 28 characters, measured once from the first rows to arrive so the columns
  never shift while scrolling.
- **Quieter info lines.** Info is set in the quietest grey, with trace and debug, so warnings
  and errors stand out from the common lines.

## Consequences

- The colouring repeats the search reader's rule for where a word ends, in TypeScript. If the
  reader changes, the colouring has to change with it; a mismatch only miscolours, it never
  changes what's searched.
- Column widths come from the first rows to arrive, which may not be typical of the rest of the
  file. A long value elsewhere is cut, as before, and shown in full in the inspector.
- A one-line scroll step still takes about 0.2 ms with 27 rows on screen. The search and its
  timing are unchanged, and the page makes no new requests: the security policy still sees
  none in Chromium, Firefox or WebKit.
