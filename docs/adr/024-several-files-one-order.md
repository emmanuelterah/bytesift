# ADR-024: Several files in one order: take the earliest next line, a byte a line

- **Status:** Accepted
- **Date:** 2026-12-13

## Context

During an incident the evidence is spread over a few files, one per service or server, and
they're easiest to read as one list in time order (§5.5). That needs three things decided: what
the order is, exactly enough that the gate can check it line by line; what to do with files that
can't be put in time order; and how to hold the order for millions of lines without breaking the
memory budget (§5).

Two rules came to mind for the order. Sorting every line by time is simple to state, but it
reorders a file's own lines wherever they go back in time. Real logs do that a little, as threads
write at once, and a reader expects a file's lines to keep their order. Merging the files as
they're written keeps each file's order, but needs a rule for which line comes next.

The plan in §5.5 held the order as runs of one file's lines, which costs 4 bytes a line once
services log at once and runs get short. Most incident files interleave that way.

## Decision

- **The rule:** repeatedly take the next line of whichever file's next line has the earliest
  time, and on a tie, the file opened first. A line without a time takes the time of the line
  before it in its file; lines before a file's first time take that first time. Each file keeps
  its own order. The baseline follows the same rule, so the gate compares the order line by line.
- **Files that go after:** a file is merged only if some line has a time and no more than 1 in
  100 of its timed lines go back in time. Small jitter from threads writing at once is merged as
  it is. A file with no timestamp field, no readable times, or more disorder is placed after the
  merged files, whole, in the order opened, and the file list says why.
- **Where the rule lives:** in the core, as a merger that runs until it needs some file's line
  times and asks for them. It works from each block's latest and last time first. Where a
  whole block of the file it's taking from comes before every other file's next line, the block
  is placed without its lines' times. That makes files that don't overlap nearly free, and
  overlapping files cost a read of their times. The coordinator runs it, asking shards for
  times 32,768 lines at a time.
- **The order is a byte a line:** which file each line comes from, plus each file's count every
  4,096 lines, so finding a line scans at most 4,096 bytes. Within any stretch of the order a
  file's lines follow each other, so a page of 200 lines takes one request per file. At most 255
  files fit in a byte; the page allows 16.
- **Columns are joined by name:** each file keeps its own chosen fields; its time field shares
  the first column and its level field the second, named after the first file's, and other
  fields share a column when their names match. Choosing fields across files comes in the next
  step.
- **One file is unchanged:** it shows its lines as soon as it's indexed, with no merging. Several
  files show once their fields are stored and their lines placed, with progress for both.

## Consequences

- A file's lines always keep their own order, and the order is exactly what the rule says,
  checked by the gate on five sets of files: mixed formats over the same hours, back-to-back
  days, untimed and jittered lines, files placed after, and copies whose every line ties.
- The order costs a quarter of what runs would where services interleave: 704,762 lines from
  three files took 0.7 MB.
- Lines whose times the column couldn't store (more than about 24 days from their block's
  first time) count as untimed, though the baseline reads them as times. The gate's files
  don't have such jumps within a block of 4,096 lines, and real logs rarely do.
- A file that's slightly out of order interleaves by its next line, not by sorting, so a line
  that's early by a few milliseconds can come just after a later line of another file. That's
  the price of keeping each file's own order.
- Search, the timeline and counts still work on one file; with several open they say so. They
  span files in the next step.
