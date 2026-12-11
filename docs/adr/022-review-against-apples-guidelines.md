# ADR-022: A review against Apple's guidelines: selection, system appearance, one main action

- **Status:** Accepted
- **Date:** 2026-12-01

## Context

I reviewed the screens against Apple's Human Interface Guidelines, taking their principles and
foundations (accessibility, colour, type, layout, writing), since bytesift is a web app and
Apple's platform conventions don't apply to it. I measured contrast from the tokens rather than
from screenshots, and looked at every page in both appearances at 1440 by 900 and 1024 by 768.

Most of the system held up. These didn't:

- **The selection could hardly be seen in graphite.** A selected row, and the chosen field
  name in the search suggestions, were tinted `#1f2e29` on `#1d2024`: 1.15 to 1 against the
  rows around them. Colour was the only cue, and there was almost none of it.
- **The appearance stopped following the system.** The first visit took the system's
  appearance, then fixed it, so a Mac that turned dark at sunset left bytesift light. Apple
  asks apps not to make people set the appearance twice.
- **Three filled jade buttons could share a screen.** Open log file in the top bar, Show the
  matching lines on the Timeline, and the matches themselves were all jade. Apple's guidance is
  one, at most two, filled main actions per view, and jade also means matches here.
- **Escape threw a search away.** A long search with a time range was gone with one key, and
  nothing brought it back.
- **The search field's focus was a one-pixel change of hue.** Apple asks for a focus ring on
  a text or search field.
- **The scrollbar's thumb was 1.5 to 1 against the rows,** under the 3 to 1 a control needs.
- **Screen readers heard nothing as the selection moved,** in the rows or along the timeline.
- **Nine type sizes, some half a pixel apart,** and secondary and quiet text only 6.2 and 5.1
  to 1 against white, so the three greys read as two.
- **A bug:** rows made while the Lines page was hidden (after visiting Timeline or File) lost
  their column cells, because the cells were written before their spans existed.

## Decision

- **Selection is a ring as well as a tint:** a one-pixel jade ring inside the row, 7.1 to 1
  against graphite and 5.3 to 1 against porcelain, on selected rows and the chosen suggestion.
- **The appearance follows the system until someone chooses,** and keeps following it as it
  changes. The switch stays light or dark; choosing the system's own appearance forgets the
  choice. The button says when the appearance is the system's.
- **One filled main action per screen.** Open log file in the top bar is a quiet capsule; the
  welcome screen keeps the filled one, and with a file open the main action is searching.
  Show the matching lines appears only when there are matches to show.
- **Escape still clears, and the line under the field offers Restore search** until something
  else is typed or searched. It stays until then rather than timing out.
- **The search field gets a soft three-pixel focus ring** in the accent wash, with its border.
- **The thumb gets its own tokens,** `--thumb` and `--thumb-hover`, 3.1 to 1 and 3.7 to 1.
- **Screen readers hear the selected row** (its number, level and the start of the record) and
  each bar reached with the arrow keys, through polite live regions. Neither speaks on scroll.
- **One type scale** in `@theme`: caption 11, meta 12, body 13, title 15, figure 22 and
  display 34 pixels, plus log 12.5 for IBM Plex Mono. Secondary text is darker (`#4a4f57`,
  8.2 to 1 in porcelain; `#b3b8bf`, 8.2 to 1 in graphite), and quiet text moves to `#666b73`
  so it passes on the selection tint too (4.6 to 1).
- **More contrast** (`prefers-contrast: more`) firms up hairlines and lifts quiet text to the
  secondary grey.
- **Each cell is written once as its span arrives,** as well as whenever its values change.

## Consequences

- The selection reads in both appearances without colour, and without raising the tint so far
  that error and fatal text on it fall below 4.5 to 1.
- The top bar no longer competes with the page for attention; a first-time visitor still has
  a filled Open log file in the middle of the welcome screen.
- The live regions repeat a line of log text to a screen reader. It is only ever text, as the
  rest of the screen is.
- The type tokens replace every fixed pixel size in `web/src/ui` and `App.tsx`. The speed test
  page still uses its own.
- Kept as it is, and worth a second look: the privacy line shows only when a request has left
  the page. Apple's Responsibility principle argues for showing the promise while it holds,
  as ADR-021 did; the File page still shows the count.
