# ADR-025: Searching several files: each reads the search, matches follow the merged order

- **Status:** Accepted
- **Date:** 2026-12-13

## Context

ADR-024 put several files' lines in one order and left search, the timeline, counts and the
field picker to work on one file. Spanning files raises four questions:

- **What a search means** when files differ: a CSV export without the column a search names,
  or a file without a timestamp asked about `@ts`.
- **How matches keep the merged order.** Each shard finds its own matches, as for one file, but
  the page pages through them in the order the files' lines are shown.
- **What to count** in a file that can't read the field named.
- **What keeping a field means** across files whose time or level fields have different names.

## Decision

- **Each file reads the search against its own fields.** A search is refused only if every file
  refuses it, with the first file's mistake shown. A file that can't run it, as `@ts` without a
  timestamp field, has no matches, the same rule as a field a file doesn't have. Narrowing a
  kept search narrows it in each file that ran it; a file that didn't searches in full.
- **Matches follow the merged order.** When every shard is done, each sends its matches as bits,
  one per row, and the core picks those lines out of the merged order: a byte per match, with
  the same checkpoints, kept with the search. A page of matches then takes one request per
  file, as a page of lines does.
- **The timeline spans every file's times,** on one scale, and adds up every file's bars. Lines
  of a file without kept times count as untimed.
- **Counts add up every file's.** A file that can't count the field named counts its lines as
  without it.
- **Choose fields lists every file's fields by name.** Keeping one keeps it in each file that has
  it. The time column keeps each file's own timestamp field and the level column its own level
  field, whatever each is called. While the files store their new fields, each file's rows show
  in the columns already there; the columns change once every file is done.

## Consequences

- One rule covers every way a file can lack what a search asks about, and it's the rule a
  single file already follows for a missing field.
- The gate checks it: on each of the five merge sets, 39 searches give the same matches, in the
  same merged order, as the baseline, which filters its own merged order by each file's matches.
- Placing a search's matches costs a read of every shard's bits (a bit a line) and a pass over
  the merged order, a few milliseconds for a few million lines, and a byte per match to keep.
- A search's mistake is the first file's. A file whose format reads the search differently, as
  CSV versus JSON lines for a dotted name, matches by its own reading.
