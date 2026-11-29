# How bytesift works

This is my write-up of how bytesift is put together and why I built it this
way. I've tried to make it readable start to finish by someone new to the
project, and still useful as a reference afterwards. Where something is
planned but not built yet, I've noted the milestone it belongs to in brackets,
like (M2). The rules every change has to follow are in `CONTRIBUTING.md`.

## What bytesift is for

When a production system misbehaves, the evidence is usually in its logs, and
those logs often arrive as one enormous file: a few gigabytes pulled off a
server in the middle of an incident. Opening a file like that is harder than it
sounds. Text editors and spreadsheets try to load the whole thing into memory
and give up. Uploading it to a hosted log service is slow, costs money, and is
often not allowed, because logs are full of customer data, IP addresses and
payment references.

I built bytesift to open these files directly in the browser and never send
them anywhere. The file stays on your disk. The browser keeps only a small map of
where each line starts, plus a handful of the most useful values from each
line, and reads the rest from disk as you scroll or search.

For the first release, I want bytesift to:

- open a 1 GB log file (JSON lines, logfmt or CSV, plain or gzipped) and let
  you start scrolling within a few seconds;
- answer simple searches like "status at least 500 and slower than 1.2
  seconds" in well under a tenth of a second once the file is open;
- run free-text searches as fast as the disk can be read, using every CPU core;
- stay under about 150 MB of memory for a 1 GB file of typical logs;
- work in current Chrome, Edge, Firefox and Safari with no special server set-up;
- make no network requests after the page has loaded, in a way anyone can check;
- open several files at once, such as the logs of a few services from the same
  incident, and show them as one list in time order;
- count the values of a field among a search's matches, such as errors by
  service.

I've deliberately left some things out of the first release: following a log
file as it grows, making sense of free-form text logs beyond plain text
search, and anything involving a server, accounts or syncing.

## The big decisions

Eight choices shape everything else in the design. Here is what I chose, and what I chose it over.

**Several independent workers, each owning part of the file.** The browser
lets a page run code on background threads, called workers. bytesift splits
the file into one slice per CPU core and gives each slice to its own worker.
I call these workers *shards*. Each one runs its own copy of the Rust engine,
compiled to WebAssembly (the format browsers use to run compiled code), and
they share nothing with each other. I considered a shared thread pool instead,
but it needs special security headers from the web server and a less stable
Rust toolchain. Independent workers avoid both, and they read from disk in
parallel as well as compute in parallel.

**A sparse index instead of a full one.** To jump to line 5,000,000 you need
to know where it starts. Recording the position of every line costs 16 bytes
per line, which is 128 MB for an 8-million-line file. bytesift records the
position of only every 64th line. To reach any other line it jumps to the
nearest recorded one and counts forward, which means reading a few kilobytes
at most. The whole index for 8 million lines fits in about 1 MB.

**Pull out the useful fields once, up front** (M2). Most searches filter on a
few fields: time, level, status code, latency, service name. While indexing,
bytesift copies those values into compact arrays in memory. Searches on them
then never touch the disk. Only free-text searches go back to the raw file.

**Keep search results as compressed sets** (M3). A search result is a list of
matching line numbers, and it can be millions long. bytesift stores it as a
*roaring bitmap*, a compressed set format that stays small and can be
combined with other sets very quickly.

**Each file format decides where a record ends.** In JSON-lines and logfmt
files, every line is one record. CSV is different: a quoted value may contain
line breaks, so a record can span several lines. Each format gets its own
rules, so a CSV file is never cut in the middle of a record.

**Unzip gzipped files once, into the browser's own storage.** A gzipped file
can only be read from the beginning, never jumped into. bytesift unpacks it
once into the browser's private storage area (the Origin Private File System,
or OPFS), and from then on treats the unpacked copy like any other file.

**Keep the engine free of anything browser-specific.** The core Rust code
knows nothing about browsers. A thin layer connects it to the web app, and the
same core powers a command-line tool. That lets me test everything quickly on
a normal machine, and compare browser speed against native speed honestly.

**My own scrolling.** Browsers limit how tall a page element can be, to
roughly 17 to 33 million pixels depending on the browser. Twenty million lines
at 22 pixels each would need 440 million. So the log view keeps a small set of
row elements on screen and tracks its position as a line number rather than a
pixel offset. The scrollbar is drawn by bytesift too.

## How the pieces fit together

bytesift runs on three levels. The page itself (the main thread) only draws
the screen and reacts to input. Behind it, one *coordinator* worker is in
charge of the open file. Behind that sit the shards, which do the heavy work.

```text
┌──────────────────────────────────────────────────────────────────────┐
│ The page (SolidJS)                                                   │
│ Search bar, log view, histogram, stats bar, record details           │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │  requests and replies
┌──────────────────────────────────▼───────────────────────────────────┐
│ Coordinator worker                                                   │
│ Holds the file, unzips it if needed, works out the format,           │
│ splits the file into slices, combines the shards' answers            │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │  searches out, results back
┌──────────────────────────────────▼───────────────────────────────────┐
│ Shards: one per CPU core, up to 8, sharing nothing                   │
│ ┌────────────────────┐ ┌────────────────────┐ ┌────────────────────┐ │
│ │ Shard 1            │ │ Shard 2            │ │ Shard N            │ │
│ │ Rust engine        │ │ same engine,       │ │ its slice always   │ │
│ │ line index         │ │ next slice of      │ │ starts on a whole  │ │
│ │ field values       │ │ the file           │ │ record             │ │
│ └────────────────────┘ └────────────────────┘ └────────────────────┘ │
└───────────────┬──────────────────────────────────────┬───────────────┘
                │ reads its slice as a stream          │ for unzipped files
┌───────────────▼────────────────────┐  ┌──────────────▼───────────────┐
│ The log file on your disk          │  │ Browser's private storage    │
│ Read in place, never uploaded,     │  │ Unzipped copies, sample      │
│ never loaded whole                 │  │ files, saved indexes         │
└────────────────────────────────────┘  └──────────────────────────────┘
```

Requests travel down this picture and answers travel back up. The coordinator
is the only part that thinks about the file as a whole. Each shard only ever
looks at its own slice.

## Where things live in the repository

The Rust code lives under `crates/` and the web app under `web/`. The Rust
engine has no browser code in it, so it can be tested and timed like any
ordinary Rust library.

```text
bytesift/
├─ crates/
│  ├─ bytesift-core/     the engine
│  │   ├─ src/index.rs       record index, for lines and CSV (M1, M2)
│  │   ├─ src/csv.rs         CSV record starts mid-file, and CSV fields (M2)
│  │   ├─ src/fields.rs      one record's fields, in any format (M2)
│  │   ├─ src/json.rs        JSON field reader (M2)
│  │   ├─ src/logfmt.rs      logfmt field reader (M2)
│  │   ├─ src/time.rs        reading and writing timestamps (M2)
│  │   ├─ src/level.rs       log levels (M2)
│  │   ├─ src/schema.rs      choosing the fields to keep (M2)
│  │   ├─ src/columns.rs     kept fields and block summaries (M2)
│  │   ├─ src/pages.rs       arrays that grow a page at a time (M2)
│  │   ├─ src/format.rs      recognising the file format (M1)
│  │   ├─ src/query/         reading searches (M3)
│  │   └─ src/search/        running searches, and counts over time (M3)
│  ├─ bytesift-wasm/     connects the engine to the browser
│  ├─ bytesift-cli/      the same engine as a command-line tool
│  └─ bytesift-gen/      makes realistic sample logs
├─ web/
│  ├─ src/ui/            what you see on screen
│  ├─ src/workers/       the coordinator and the shards
│  ├─ src/protocol/      the messages they send each other
│  ├─ src/bench/         the file-reading speed test page (bench.html)
│  ├─ src/baseline/      a plain TypeScript version of searching: the check on
│  │                     bytesift's answers (M3), and for fair speed tests (M4)
│  └─ scripts/           the engine build, and the gate that compares answers
├─ scripts/             checks run by CI, like the line-length check
├─ benchmarks/           speed tests and their results
└─ docs/                 this document
```

The engine leans on a few well-established Rust libraries: `memchr` for
finding characters in text very quickly, `regex` for pattern search, `roaring`
for compressed result sets, and `wasm-bindgen` to talk to the browser. It does
not use a general JSON parser on the hot path; a small purpose-built reader
pulls out just the fields it needs. The web app uses Vite, SolidJS, TypeScript
and Tailwind.

## Opening a file

Opening a file means turning one large file into several slices, each with
its own index, ready to be scrolled and searched. Here is what happens, in
order.

1. **You pick a file.** You drop it on the page or choose it from a dialog. The
   page hands the file to the coordinator. The browser passes a reference to
   the file, not its contents, so nothing is copied.
2. **If it is gzipped, it gets unpacked.** Gzipped files start with two
   telltale bytes. The coordinator streams the file through the browser's
   built-in decompressor and writes the result into private storage. From then
   on, that unpacked copy is the file.
3. **The format is recognised.** The coordinator reads the first megabyte and
   decides whether it is JSON lines (each line a `{…}` object), logfmt (lines
   of `key=value` pairs) or CSV (a header row, then rows with the same number
   of fields, with commas and line breaks inside quotes not counted). The
   first megabyte must hold the header and at least one whole record for a
   file to be recognised as CSV. You can override the guess.
4. **The useful fields are chosen.** From the records in the first megabyte
   (up to ten thousand), bytesift picks up to eight fields worth keeping in
   memory: a timestamp, a log level, numbers that appear in nearly every
   record, and text fields that only take a limited number of values, such as
   service names. "What is kept in memory" below has the exact rules. You can
   change the choice with the field picker.
5. **The file is split.** The file is divided into equal slices, one per CPU
   core, up to eight. Each cut is then moved forward to the start of the next
   record, so no record is ever split between two shards (for CSV, see
   "Splitting a CSV file safely" below). Files under 32 MB
   get a single shard, because starting several workers would take longer
   than the work itself.
6. **Every shard indexes its slice at the same time.** Each shard reads its
   slice as one continuous stream, finds where each record starts, and notes
   the position of every 64th record. If the number of bytes it receives
   doesn't match the slice, the file changed while being read, and opening
   stops with a clear error.
7. **The results are combined.** Each shard reports how many records it found.
   The coordinator adds them up, so it can turn "line 5,000,000 of the file"
   into "line 1,234 of shard 3", and tells the page the file is ready. From
   here on you can scroll.
8. **The chosen fields are filled in.** Each shard reads its slice a second
   time and copies the chosen fields into memory, while still answering
   requests for rows between pieces of the file, so scrolling keeps working.
   A record split between two pieces is put back together from a small
   carry-over buffer, capped at 1 MB so a file with no line breaks can't use
   unbounded memory. The stats bar shows progress, then the fields and their
   memory. Rows fetched before the fields were ready are fetched again.

Reading fields costs about twenty times as much per byte as finding where
records end, so doing both in one pass made opening four times slower: a
500 MB CSV took 1.5 seconds before anything could be scrolled. Reading the
file twice costs a little more in total, but scrolling starts as soon as the
fast index is done. Fields only matter for the level colours, the field
picker and searching, none of which you need in the first second.

Blank lines are ignored throughout: they are not counted and never appear in
the view. The code that builds the index and the code that later finds a line
follow exactly the same rule, so they can never disagree.

### Where a record ends

| Format | A record ends at | Notes |
| --- | --- | --- |
| JSON lines | each line break | JSON does not allow raw line breaks inside values, so this is always safe |
| logfmt | each line break | Values can be quoted, but never across lines |
| CSV | a line break outside quotes | A quoted value may contain line breaks, so plain line breaks are not enough |

### Splitting a CSV file safely

CSV makes splitting tricky. A shard that starts reading halfway through the
file cannot tell whether it has landed inside a quoted value. To be certain,
it would have to count every quote mark from the beginning of the file, which
means reading the whole file once before any shard can start.

So the coordinator guesses each cut, and checks the guesses afterwards.

**The guess.** Around each proposed cut I look for a run of quote marks that
can only mean one thing. In valid CSV, quotes inside a value are always
doubled, so a run of an odd number of quotes is either the opening quote of a
value (it comes right after a comma or line break) or the closing one (it comes
right before one). When a run has a comma or line break on one side only, I
know which it is, and so whether the bytes after it are inside quotes. From
there, the first line break outside quotes is the cut. When the 64 KB around
the cut holds no such run, I take the first line break and hope. On valid CSV
the first kind of guess is never wrong; the second is wrong only when the
whole window sits inside one long quoted value.

**The check.** Every shard counts the quote marks in its slice while it
indexes, which costs nothing extra. Once all shards are done, the coordinator
adds the counts up in order. A cut is right exactly when an even number of
quotes comes before it. A wrong cut is moved to the next real record start
(reading forward from it, now knowing it was inside quotes), and only the
shards whose slices changed are indexed again. The result is exact either way;
a bad guess only costs time. The number of moved cuts is reported as
`repairedBoundaries` when a file opens.

**The header.** The first non-blank record of a CSV file is its header. It is
not counted as a row: indexing starts right after it, and the page shows it
above the rows. A header longer than 1 MB is refused with a clear message.

**Line breaks inside values** are shown as ↵, so every record stays one row
tall in the view.

### Reading field values

Every format has a small reader that walks a record's top-level fields in
order, without copying anything. Each value comes back as the bytes it was
written as, plus what kind of value it is. It is only decoded into text, a
number or a time when something asks, so a field nobody wants costs a scan and
nothing more.

- **JSON lines.** The reader steps from key to key. Strings are scanned to their
  closing quote, and nested objects and arrays are skipped by counting
  brackets, so they are not checked on the way. A nested value such as
  `http.status` is read the same way, by walking the inner object, when a
  search asks for it. Escapes are decoded the way JSON defines them, including
  `\u` pairs for characters such as emoji.
- **logfmt.** I follow the grammar of the Go logfmt decoders: a key is a run of
  characters other than spaces, `=` and `"`; a value is such a run or a quoted
  string with backslash escapes; `key=` is empty and a lone `key` means true.
  Anything else between pairs is skipped.
- **CSV.** Values are split on commas outside quotes, the same rule that
  decides where records end, and `""` inside quotes is read as `"`. Columns
  get their names from the header row.

A record that breaks the rules gives back the fields before the problem, then
says where it went wrong, such as "byte 29: a quote is never closed". Only
JSON and an unclosed logfmt quote can fail; CSV always reads, the way
spreadsheet programs do.

A value reads as a number only if it looks like one. A JSON string such as
`"200"` stays text, since JSON says so; logfmt and CSV have no types, so their
values are read as numbers when they parse as numbers.

**Timestamps** are understood in these forms:

- RFC 3339, as in `2026-11-28T14:30:00.152Z`, plus what real logs do with it: a
  space or lower-case `t` before the time, a comma before the fraction (as
  Python's logging writes it), and offsets written `+03:00`, `+0300` or `+03`.
  A time with no offset is read as UTC.
- Unix time as digits, the unit told by length: 9 to 11 digits are seconds
  (optionally with a fraction), 12 to 14 milliseconds, 15 to 17 microseconds,
  18 or 19 nanoseconds. Shorter numbers are never times, so a status code or a
  duration is not mistaken for a moment in 1970.
- The web-server access-log style, `28/Nov/2026:14:30:00 +0000`, with or
  without brackets.

Dates that don't exist, such as 31 November, are refused rather than rolled
over. Times are kept to the millisecond.

I checked the readers against independent ones. The JSON reader agrees with
`serde_json` on 5,000 random objects full of escapes, emoji, nested values and
odd spacing. The CSV reader agrees with Python's `csv` module on every field of
a 300 MB generated file, 3.3 million records including multi-line values.

Reading every field of every record, timestamp included, runs at about
600–660 MB/s on one core natively, for all three formats. Step 3 copies only
the chosen fields during indexing, and I'll measure that in the browser before
deciding whether the readers need to be faster.

### Gzipped files

Before unpacking, bytesift checks how much private storage the browser will
allow. The unpacked size is not known in advance (the gzip format only records
it reliably for files under 4 GB), so bytesift refuses up front only when the
file clearly will not fit, and stops cleanly if it runs out of room partway.

It also asks the browser to keep this storage rather than clear it when space
runs low. Each unpacked copy is labelled with the original file's name, size
and modification time, so opening the same gzipped file again skips the
unpacking.

Writing these copies follows the same all-or-nothing rules a database would:

- The data is written and flushed first. Only then is a small "complete"
  marker written next to it, recording the copy's size and a format version. A
  copy without a matching marker is never used, so a half-written copy can't be
  mistaken for a whole one.
- Before reusing a copy, bytesift checks that its real size matches the
  marker. If it doesn't, the copy is rebuilt.
- Only one tab or worker unpacks a given file at a time. The writer takes a
  named lock first (the browser's Web Locks API), and checks again for a
  finished copy once it has the lock, in case another tab finished meanwhile.
  The wait for the lock is limited to ten minutes, so a lock left stuck by a
  crashed tab can't freeze the app.
- If unpacking fails partway, the partial copy is deleted.

Log rotation often produces gzip files made of several pieces joined
together. These need testing in every browser; see the risks below.

## What is kept in memory

Each shard keeps three things:

- **The line index:** the position of every 64th record.
- **Field values:** one compact array per chosen field, with one bit per
  record marking where a value is missing or couldn't be read.
- **Block summaries:** the records are grouped into blocks of 4,096. For each
  block, bytesift notes the earliest and latest timestamp, the smallest and
  largest value of each number field, and which log levels appear. A search
  for errors after 14:00 can then skip whole blocks without looking inside
  them (M3).

### Which fields are kept

A field qualifies if at least 90% of the sampled records have it and at least
95% of those values read the same way. Then, up to eight fields:

- **One timestamp,** preferring a field called `ts`, `time`, `timestamp` and so
  on, but taking any field whose values are times.
- **One log level,** preferring a field called `level`, `lvl` or `severity`.
  Levels are read in any case and in the usual spellings (`warning`, `err`,
  `critical`, syslog's `notice`, pino's numbers 10 to 60) and mapped onto
  seven: trace, debug, info, warn, error, fatal, and other. A number field
  only counts as a level if its name says so, so a field of 10s and 20s isn't
  mistaken for one.
- **Numbers.**
- **Text with few distinct values,** at most 1,000 and at most one for every
  ten records, such as service names or paths. A field where nearly every
  value is different, like a trace id, is left out: a list of its values
  would cost more memory than the file it came from.

Fields then keep the order they first appear in, after the time and level.

### How values are stored

| Kind of field | Stored as | Bytes per record |
| --- | --- | --- |
| Timestamp | offset in milliseconds from the first time in its block | 4 |
| Log level | one of seven levels | 1 |
| Whole number from 0 to 65535, like a status code | 16-bit number | 2 |
| Other number | 32-bit float, about 7 significant digits | 4 |
| Text with few distinct values | number into the field's list of values | 2 |

A few edge cases:

- If a field picked as a 16-bit number later holds 70000 or 3.5, the whole
  column is converted to 32-bit floats on the spot, so nothing is lost.
- A time more than about 24 days from its block's first time can't be stored
  as an offset and is marked missing, as is text after a field's 65,536th
  distinct value. Both are counted, so they can't hide.
- Text is looked up by its raw bytes and only checked as UTF-8 when it is new,
  using a hash table that resists flooding, so a crafted file can't make it
  slow.
- Each block notes which columns had a value they couldn't store, and which
  32-bit float columns had to round a value. Each level column remembers how
  each level was written: `ERROR` every time, or more than one way. Searches
  use these to know when an answer from memory is certain. They cost two
  bytes per block and a few bytes per level.

Arrays grow one page at a time, a page being one block's worth of values,
rather than by doubling: memory given to WebAssembly is never given back, and
doubling would leave up to twice the space reserved for good.

### Measured

For the generated logs, the seven chosen fields (time, level, service,
status, latency, path and message) take **16.0 bytes per record**: 15 for the
values and 7 bits of missing markers. A 300 MB JSON lines file of 1.7 million
records needs 26.7 MB of stored fields, and the whole engine, both shards
included, reserves 33.6 MB: about 3.4 MB per shard on top of the fields.

That puts the 1 GB, 8-million-record file the targets are built around at
about 156 MB with eight shards: 128 MB of fields, 27 MB for the shards and
1 MB of index. That is just over the 150 MB budget, because seven fields
qualify here where the budget assumed five. With these logs' real line length
of 180 bytes, 1 GB is 5.8 million records and about 120 MB.

I've decided to let files of very short lines go over the budget rather than
keep fewer fields automatically. The cost is per record, so only files with
far more records than usual pass 150 MB, and then only by a little: about
156 MB for 1 GB of compact CSV with seven fields. Dropping fields on my own
would make searches on them slower without saying why, and the field picker
already lets anyone who cares about memory drop the fields they don't need.
The Stored fields badge shows what the kept fields cost, so the trade is in
plain view.

Storing fields is the slow part. On one core, reading every record's fields
runs at 390 MB/s natively for JSON lines and 230 MB/s for CSV, whose records
are half as long; WebAssembly manages about two-thirds of that. On an
eight-core Windows machine in Chrome, a 500 MB CSV took 1.5 seconds with
fields stored in the same pass as indexing, against 0.37 seconds for the
index alone. That is why fields are now filled in a second pass (step 8
above). On the eight-core Windows machine, a 2 GB file of JSON lines can be
scrolled after about one second, and its seven fields are ready about four
and a half seconds after that, in both Chrome and Edge. "Milestone 2
results" has the details.

I checked every stored value against a fresh read of its record, for every
record of generated JSON lines and CSV files, along with every block summary.
In the browser, the values each engine shows match the command line's on
every row checked, in Chromium, Firefox and WebKit.

### Saved indexes (M4)

A shard will be able to save its index and stored fields into the browser's
private storage, labelled so that the same file is recognised later. Reopening
the file then takes moments instead of re-reading it.

### Several files at once (M4)

During an incident the evidence is often spread over a few files: one per
service, or one per server. bytesift will open several at once and show them
as one list, in time order, with each line marked with the file it came from.

Each file opens exactly as a single file does, with its own index, kept
fields and block summaries, so files of different formats can be mixed: a
JSON lines file from one service next to a CSV export from another. The
shards are shared out between the files by size, so the total stays at one
per core however many files are open.

The order across files comes from each file's kept timestamp field. Logs are
almost always written in time order already, so the coordinator doesn't sort
every line. It walks the files' blocks by their time ranges and only merges
lines where two files' ranges overlap, keeping the result as runs of
consecutive lines from one file. Where services log at once, runs get short,
and in the worst case the order costs 4 bytes a line. A file with no
timestamp, or one whose lines are badly out of order, can't be placed by
time, so it's shown after the others, as it is, and the stats bar says why.

A search runs on every file with the same text. Each file reads it against
its own fields, so a condition on a field one file doesn't have simply
doesn't match there, the same rule as for a single file. Matches are shown in
the same merged order, and the histogram adds up every file's counts.

## Searching (M3)

A search combines conditions on fields with plain words to look for anywhere
in a record. Some examples:

```text
status >= 500 AND latency_ms > 1200
path =~ "^/api/v2/payments" message CONTAINS "timeout"
(level == "ERROR" OR level == "FATAL") AND NOT service IN ("healthcheck", "probe")
"connection reset" @ts >= "2026-11-28T14:30:00Z"
```

Writing two conditions side by side means both must hold, the same as `AND`.
Keywords can be written in any case. `=~` matches a regular expression,
`CONTAINS` looks for text inside a field, and `@ts` always means "the
timestamp field", whatever it is called in the file.

A few rules decide the edge cases:

- If a record doesn't have the field, the condition is false. That includes
  `!=`. To find records missing a field, use `NOT field EXISTS`.
- Comparing a number field with a number written as text, like `"500"`, works
  as you would expect. Durations such as `2s` or `150ms` compare against
  number fields in milliseconds.
- `==` and `CONTAINS` care about upper and lower case. `ICONTAINS`, and regular
  expressions starting with `(?i)`, do not.
- Selecting a time range on the histogram adds an `@ts` condition to the search.
- When a search has a mistake in it, the error points at the exact word, and
  the search bar underlines it.
- Keywords are reserved. To search for a word like "in" or "and", put it in
  quotes: `user logged "in"`.
- Text values go in double quotes. Bare values can only be numbers,
  durations, `true` and `false`, so `level == ERROR` is a mistake and
  `level == "ERROR"` is right.
- Inside double quotes, `\"` is a quote and `\\` a backslash. Any other
  backslash stays as written, so regular expressions such as `"\d+\.json"`
  need no doubling.
- `@ts` takes any time bytesift can read in a log, quoted or not, Unix time
  included: `@ts >= 1764340200`. A field actually called `@ts` is written in
  backticks.
- Names with characters such as spaces go in backticks: `` `user name` ``.
  Dots in a plain name separate the parts of a path into nested values, as in
  `http.status`; inside backticks they're part of the name.
- A search can be up to 16 KB long, nest brackets and NOT up to 64 deep, and
  hold up to 1,000 conditions and listed values. No one types more by hand,
  and the limits keep a pasted search from using unbounded time or memory.

### How a search is read

I wrote the reader by hand rather than with a parser library. In a trial, I
built the same part of the grammar three times, with `nom`, with `winnow` and
by hand, and gave each the same ten broken searches. Only the hand-written
one pointed at the exact word every time and said what was wrong in plain
words. The libraries reported a position with a generic or internal message,
and one quietly read `12xs` as the number 12 followed by the word "xs". The
hand-written reader also compiled the smallest, and it needs no dependency.

Reading takes three steps. The text is split into tokens: brackets,
operators, quoted text, names in backticks and bare words. The tokens are
read into a tree by following the grammar in the appendix. Then the tree is
tidied into a standard shape:

- NOT is moved onto single conditions, so `NOT (a OR b)` becomes
  `NOT a AND NOT b`. It is never folded into an operator, because
  `NOT status == 500` holds for records without `status` and `status != 500`
  doesn't.
- ANDs inside ANDs and ORs inside ORs are merged, their parts are sorted, and
  repeats are dropped. `IN` lists are sorted the same way, and `IN` with one
  value becomes `==`.
- Durations become milliseconds, and times for `@ts` become timestamps.

The tidied tree is then written back out as text, the search's standard form.
Two searches that mean the same thing have the same standard form, which is
how a remembered search is recognised. It is also what the coordinator sends
to the shards, instead of a separate binary form. Each shard reads it again,
which takes microseconds, so there is only one reader to keep correct.

Tests check that thousands of generated searches read back from their
standard form unchanged, that tidying never changes which records a search
matches, and that any input at all gives either a search or an error that
points inside the text. `bytesift-cli check "<search>"` prints a search's
standard form or points at its mistake.

### What a condition means

Every condition is decided from the field's text, with escapes decoded. How
the value was written doesn't matter: `500`, `"500"` and `5e2` are the same
number. Whether the field is kept in memory doesn't matter either. Memory
only makes an answer faster, and tests check that it never changes one.

- A field's value is the first one in the record with its name. In JSON, a
  dotted name like `http.status` is a key with that whole name if the record
  has one, and otherwise `status` inside the object `http`.
- Text reads as a number if, with spaces trimmed, it starts with a digit,
  `-`, `+` or `.` and is a finite decimal number. It reads as a time if
  bytesift can read it as a time in a log.
- Comparing with a number compares numbers, and a value that isn't a number
  fails. Comparing with text compares numbers if both sides read as numbers,
  otherwise times if both read as times, otherwise the text byte by byte. So
  `ts > "2026-11-28T14:00:00Z"` compares times however `ts` is written, and
  `status == "500"` matches `500`.
- `true` and `false` match the text `true` and `false`.
- `!=` holds for any value that `==` doesn't, so `status != 500` matches a
  `status` of `"unknown"` but not a record without a `status`.
- `CONTAINS` looks in the field's text. `ICONTAINS` ignores the case of the
  letters A to Z only, which keeps it exact and fast: `é` and `É` differ.
- Text on its own, like `"timeout"`, matches if it appears in the record as
  written, or in the decoded text of a top-level key or value, so `"café"`
  finds `"caf\u00e9"`.
- Regular expressions match the field's text as bytes, in ASCII mode: `\d`,
  `\w`, `\s` and `(?i)` cover ASCII only, like `ICONTAINS`, and `.` is any
  single byte except a line break. Literal letters such as `é` match as
  written.

### How a search runs

bytesift tries to answer as much as it can from memory before touching the
disk, and to touch the disk as little as possible when it must.

First, the search is tidied up into a standard shape, so that searches that
mean the same thing are recognised as the same. Next, every condition that
only involves stored fields is answered from memory, using the block
summaries to skip whole blocks. That alone often settles the search.

Whatever is left needs the raw text, and only the parts of the file holding
those records are read. The sparse index saves where every 64th record
starts, and memory's answer holds 64 rows per word, so each word says whether
one stretch of the file is needed. Stretches less than 64 KB apart are read
together, up to 16 MB at a time. A search settled from memory reads nothing.

Before reading any record's fields, bytesift works out which words *must*
appear in a matching record and does a very fast check for them. The words
come from text on its own, `CONTAINS`, `ICONTAINS`, `==` with text that reads
as neither a number nor a time, and the names of the fields a condition
needs, which JSON and logfmt write in every record that has them. Most
records fail this check and are skipped without further work. Records
containing a backslash (or, in CSV, `""`) skip this shortcut, since decoding
could turn other bytes into the word. Only the records that pass are read
properly and checked, the cheapest parts of each AND and OR first. Tests
check that the shortcut never turns away a matching record.

Each shard sends back how many lines matched, and keeps the matching lines
themselves for paging and the histogram.

Each shard keeps its own matches, one bit per row, and the coordinator works
out, for any position in the results, which shard and which line it is, by
counting the matches of the shards before it. So it never has to merge
millions of line numbers. Coordinator and shards remember the last eight
searches. Running one of them again shows its results at once, and narrowing
one ("…and also `status == 502`") only looks through its matches: a search
narrows another when it has all of that one's AND-ed conditions. A new
search replaces the one still running. Each shard checks whether a newer
search has started before every read, and stops if one has, while still
answering requests for rows in between.

The exact grammar is in the appendix at the end.

### Answering from memory

Memory answers every row with yes, no or maybe. Yes and no are certain, and
only the maybe rows have their records read and checked. Several things keep
every yes and no exact and maybe rare:

- A missing value usually means the record doesn't have the field, so a
  condition on it is no. But a block whose column had values it couldn't
  store says so, such as a far-off time, a quoted number in a number column,
  or text past a full value list. In that block, a missing value is maybe.
- Text columns are answered per distinct value: each value in the list is
  checked once, and then every row is a lookup. That is exact for any
  condition.
- A level is stored as one of seven, which loses how it was written. Each
  level column remembers the spelling of each level, and while a level was
  always written the same way, conditions on it are exact. `level == "ERROR"`
  is exact in a file that always writes `ERROR`, and maybe for the error rows
  of a file that writes both `ERROR` and `error`.
- Numbers compare exactly, except in a block where a 32-bit float had to
  round a value. There, a row whose value is too close to the compared number
  to tell is maybe. The text of a number could be `500` or `500.0`, so
  `CONTAINS` on a number column is maybe.
- Before any rows are looked at, each block is judged from its summary: its
  time range, its levels, and the range of each number column. A block where
  no row can match is skipped. Only the first time and level columns have
  summaries.

On one core, for 2.9 million records (500 MB of generated JSON lines),
`status >= 500 AND latency_ms > 1200` is answered in 7 ms, skipping 278 of
711 blocks. A five-minute time range takes 0.2 ms, skipping 701 blocks, and
`path CONTAINS "payments" OR status == "404"` takes 19 ms. With eight
shards, each answers its own part at the same time.

Tests compare memory's answers with every record for thousands of searches,
on generated files and on a file made to be awkward in every way the store
can be. `bytesift-cli search <file> "<search>" --check-all` does the same
for any file.

### The histogram

The histogram counts lines, or a search's matches, over time, from the kept
timestamp field: the one `@ts` stands for. Each shard counts its own rows
from memory, skipping blocks whose time range falls outside the histogram,
and the coordinator adds the counts up. Error and fatal lines are counted
apart and drawn in red on top.

The coordinator first finds the file's earliest and latest time from the
block summaries, then picks the narrowest round bar width (1 second, 5
seconds, a minute, 15 minutes, an hour, a day and so on) that covers them in
at most 120 bars. Bar edges then fall on whole seconds, minutes or hours, and
the axis stays the same when a search is shown, so bars can be compared.

Dragging across the bars adds a range to the search, such as
`@ts >= "2026-11-28T09:10:00.000Z" AND @ts < "2026-11-28T10:25:00.000Z"`.
What was in the search box goes in brackets, so an OR in it can't swallow
the range. A second drag replaces the range rather than adding another, and
"Clear time range" takes it away. A range on a search is a narrower search,
so it only checks the earlier matches, usually settling them from memory.

The histogram needs the timestamp field kept in memory. If it isn't, because
the file has none or it was left out in the field picker, the histogram
says so instead of reading the file. Lines without a time are counted and
shown as a number beside it.

### Counting by field (M4)

Searching finds the lines; counting says what they have in common. Picking a
field, from the field picker or by clicking one in a record's details, shows
its most common values among the current search's matches, with how many
lines have each, such as errors by service. Twenty values are shown at most,
with the rest added up as "other". Clicking a value adds it to the search,
so `level == error` becomes `level == error AND service == "ledger"`.

A kept field is counted from memory. Each shard counts the codes of its
matching rows, which takes a few milliseconds even for millions of lines,
and the coordinator adds the counts up and turns the codes back into text.
For a kept number field, bytesift shows the smallest, largest and average
value instead, since counting every distinct number rarely helps.

A field that isn't kept has to be read from each matching record, the same
way the raw text is searched, with the same progress line and the same
limits on memory. Each shard keeps at most 100,000 distinct values; past
that, the counts are marked as partial rather than growing without limit.
The gate checks every count against the baseline, as it does for searches.

### Searching the raw text

For regular expressions, bytesift uses the `regex` crate, which matches in
linear time whatever the pattern, so a crafted pattern can't hang a tab. I
compared it with `regex-lite` on a million generated log lines. `regex-lite`
adds only 41 KB to the browser engine, gzipped, against 255 KB, but it was
over 100 times slower on unanchored patterns: 3 µs a line for `time.?out`,
or 36 seconds for 12 million lines, against 34 ns. I build `regex` with only
its literal search and lazy DFA, and without Unicode tables, which saves
112 KB gzipped against the full crate. Without the lazy DFA it was over 100
times slower on some patterns, such as `[0-9a-f]{16}x`; as built, it stays
within about 25% of the full crate's speed. Each pattern may
compile to at most 512 KB, with a matching cache of at most 256 KB, and a
search may have at most 16 patterns, so memory stays bounded across shards.

On a two-core test machine, with the file already in the operating system's
cache, checking all 2.9 million records of the 500 MB file:

| Search | Time |
| --- | --- |
| `"connection reset"` | 0.11 s |
| `"reset" OR "refused" OR "timeout"` | 0.16 s |
| `trace_id == "77cbc4a133c2d0f6"` | 0.14 s |
| `trace_id =~ "^ab"` | 0.66 s |

Before the quick check, the first search took 0.79 s on one core. The
regular expression is slower because every record names `trace_id`, so the
check lets everything through, and each record's fields have to be read.
When memory narrows a search first, only the stretches with records left to
check are read. `@ts < "2026-11-28T08:30:00Z" AND trace_id =~ "^ab"` reads
42 MB of the 500 MB. Rows scattered through the whole file still touch most
stretches: `status >= 500 AND trace_id CONTAINS "a1"` checks 29,185 records
but reads 466 MB, because only every 64th record's position is saved.

`bytesift-cli search` checks records on every core, each thread reading its
own share of the stretches, the way shards do in the browser.

A stretch of 64 records is usually a few kilobytes, but a crafted file can
make one gigabytes long. A shard reads a stretch over 16 MB as a stream
instead, record by record, and checks a record longer than 1 MB on its first
1 MB, the same limit storing fields has. Matches in such a stretch are shown
the way any row is, cut short past 16 KB.

In the browser, on the two-core test machine, a 120 MB file of 700,000
records searches in about the same time in Chromium, Firefox and WebKit:
`status >= 500 AND latency_ms > 1200` in 0.01 s, settled from memory;
`"connection reset"` in 0.2 to 0.3 s; and `trace_id =~ "^ab"`, whose field
isn't kept, in 0.3 to 0.4 s.

## How the parts talk to each other

The page, the coordinator and the shards communicate only by sending messages.
Every message type is written down in one place, `web/src/protocol/`, and all
three sides use the same definitions, so a change in one place shows up as an
error everywhere it matters. The page only ever talks to the coordinator; the
coordinator is the only thing that talks to shards. Each request carries a
number, and the reply carries the same number back.

`web/src/protocol/messages.ts` holds the messages that exist so far. The full
set I'm working towards is below; the search and histogram messages are
already built.

From the page to the coordinator:

```ts
type UiRequest =
  | { id: number; type: "open"; file: File; format?: Format }
  | { id: number; type: "setFields"; kept: number[] }   // indexes into the opened file's candidates
  | { id: number; type: "search"; text: string }           // a newer search replaces an older one
  | { id: number; type: "rows"; from: number; count: number; search?: number }
  | { id: number; type: "histogram"; buckets: number; search?: number }
  | { id: number; type: "record"; row: number }            // one full record, for the details panel
  | { id: number; type: "close" };
```

From the coordinator back to the page:

```ts
type UiEvent =
  | { type: "progress"; phase: "decompress" | "index"; bytesDone: number; bytesTotal: number; mbPerSec: number }
  | { type: "opened"; id: number; format: Format; rows: number; fields: FieldInfo[]; timeRange?: [number, number] }
  | { type: "fieldsProgress"; openId: number; bytesDone: number; bytesTotal: number }
  | { type: "fieldsReady"; openId: number; ready: FieldsReady }   // missing counts, memory, time
  | { type: "fieldsFailed"; openId: number; message: string }
  | { type: "searchStarted"; id: number; run: number; standard: string }
  | { type: "searchCleared"; id: number }                      // the search was blank
  | { type: "searchMistake"; id: number; message: string; start: number; end: number }
  | { type: "searchProgress"; run: number; bytesDone: number; bytesTotal: number }
  | { type: "searchDone"; run: number; result: SearchResult }  // matches, settled, read, time
  | { type: "searchFailed"; run: number; message: string }
  | { type: "rows"; id: number; from: number; rows: RowView[] }  // RowView = { row, text, truncated }
  | { type: "histogram"; id: number; histogram: HistogramView | null; unavailable?: string }
    // HistogramView = { start, width, counts, errors, untimed }
  | { type: "telemetry"; wasmBytes: number; shards: number; cacheHits: number };
```

Between the coordinator and each shard:

```ts
type ShardRequest =
  | { type: "init"; shard: number; module: WebAssembly.Module; file: File;
      start: number; end: number; averageRecordBytes: number; format: Format;
      fields: FieldSpec[] }
  | { type: "search"; run: number; standard: string; header: string | null;
      timestamp: string | null; within: number | null; keep: number[] }
  | { type: "stopSearch"; keep: number[] }
  | { type: "rows"; reqId: number; localFrom: number; count: number; search?: number }
  | { type: "storeFields" }   // the second pass, sent once indexing is done
  | { type: "timeRange"; reqId: number; timestamp: string; header: string | null }
  | { type: "histogram"; reqId: number; timestamp: string; header: string | null;
      search?: number; start: number; width: number; count: number };

type ShardEvent =
  | { type: "indexed"; shard: number; records: number; quotes: number }
  | { type: "fieldsProgress"; shard: number; bytesDone: number }
  | { type: "fieldsStored"; shard: number; fieldBytes: number; missing: number[];
      storedKinds: number[] }
  | { type: "searchProgress"; shard: number; run: number; bytesDone: number; bytesTotal: number }
  | { type: "searchDone"; shard: number; run: number; matches: number; certain: number;
      checked: number; bytesRead: number }
  | { type: "searchFailed"; shard: number; run: number; message: string }
  | { type: "rows"; reqId: number; rows: ShardRow[]; localRows: number[] }
  | { type: "timeRange"; reqId: number; range: number[] }   // [first, last], or empty
  | { type: "histogram"; reqId: number; values: number[] };   // counts, errors, untimed
```

A few habits keep this fast and predictable. Showing a page of lines costs one
message to one shard, one read from disk and one call into the engine, however
many lines the page has. Lines are stored back to back, so the shard reads
from the nearest saved position once, sized from the file's average line
length, and the engine finds every line in that block in a single pass. A read
never grows past 16 MB, so one enormous line can't use unbounded memory; a
line longer than that is shown cut short. The coordinator compiles the
WebAssembly engine once and gives the compiled copy to every shard, instead of
each shard compiling its own. Searches are checked once by the coordinator and
sent to shards in their standard form. Large results are handed over to the
receiver rather than copied. Line requests are limited to 200 lines at a time,
and each line to 16 KB of text; the details panel fetches the full record
separately when you need it. And the page ignores any reply that belongs to a
search you have already replaced, so typing quickly never shows stale results.

## What you see on screen

The page never touches the log data itself. One module, `engine.ts`, wraps the
conversation with the coordinator and exposes simple values the screen can
react to: progress, the open file's details, and the lines to show.

### Scrolling

As explained in the decisions above, the log view does its own scrolling. It
keeps a small set of row elements and reuses them as you move. Its position is
a line number. The mouse wheel, trackpad and keyboard (Page Up/Down, Home, End,
and `j`/`k`) all move it in lines, and the scrollbar maps its position straight
onto the line number, so it behaves the same for a hundred lines or a hundred
million.

Lines are fetched 200 at a time and the most recently used pages are kept,
along with the pages just above and below the view. A line that hasn't
arrived yet shows as a placeholder, so the view never jumps. You'll also be
able to jump straight to a time (M3) or a line number.

### Parts of the screen

| Part | What it does |
| --- | --- |
| Search bar | Where searches are typed. Enter searches, Escape clears, and `/` jumps here from the log view. A mistake is underlined under the exact word, with the reason below. A line below says how a search is going, or what it found, how much memory settled and how much was read |
| Stats bar | File size, line count, indexing speed, memory used, and the network-request counter |
| Histogram | Lines over time, or a search's matches, with errors in red on top. Hover over a bar for its counts; drag across bars to search that time range |
| Log view | The scrolling list of lines, with line numbers and a coloured bar per log level. After a search, only the matches, each with its line number in the file |
| Record details | The selected record in full, with its real line breaks, and its kept fields. In M3, a tree or table where clicking a value adds it to the search |
| Field picker | Every field found when the file opened, how often it appears and how it would be stored, or why it can't be. Pick up to eight |
| File list (M4) | The files open together, each with its format, line count and colour, and why one couldn't be placed by time |
| Counts panel (M4) | A field's most common values among the current matches, with counts. Click a value to add it to the search |
| Speed test panel (M4) | Runs the benchmarks in your own browser |
| Sample loader (M4) | Creates the sample outage file and opens it |

### Reading records

Every row is one line tall, whatever the record holds, because rows of fixed
height are what let the view scroll through millions of records without
measuring any of them. A line break inside a CSV value shows as ↵.

To read a record in full, click it and press Enter, or double-click it. A
panel opens under the log view with the record as written, line breaks and
all, beside its kept fields. The arrow keys (or j and k) then move from record
to record, and Escape closes the panel.

The bar at the left of each row shows the record's log level: grey for trace
and debug, green for info, amber for warnings, red for errors and a brighter
purple for fatal. It comes from the stored level field, so it appears once the
fields have been read, and not at all for files without a level.

### Changing which fields are kept

The field picker lists every field found in the first megabyte, in the order
they first appear, with the share of records that have it and how it would be
stored. A field that can't be kept says why: nearly every value differs (a
trace id, say), its values are nested objects, or its values are of mixed
kinds.

Choosing other fields doesn't reopen the file. Each shard drops its stored
fields and reads its slice again for the new ones, in the background, as it
does after opening; scrolling keeps working. Each choice is numbered, and a
shard stops an older pass at its next piece of the file when a newer one
arrives, so choosing twice in quick succession only ever ends with the second.
The page asks for fields by their place in the list rather than by name and
kind, so it can't ask the engine to store a field in a way the survey didn't
allow.

If more than one time or level field is kept, the block summaries use the
first of each.

### Staying smooth

At 60 frames per second, each frame has about 16 milliseconds. Scrolling
updates only the sixty or so visible rows, the histogram redraws only when its
data changes, and the stats bar updates at most four times a second.

## Keeping your data private

Saying "your logs never leave your machine" is easy. bytesift is built so the
browser enforces it and anyone can check it.

**The browser blocks outgoing data.** Every production build carries a
*Content Security Policy*: a set of rules the browser enforces on the page. It
says the page may only load its own files and may not send data to any other
address. Because it is written into the page itself, it works on any web host,
including ones that don't let you set server headers. The policy, added to the
page by `web/vite.config.ts`:

```text
default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self';
connect-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self';
manifest-src 'self'; base-uri 'none'; form-action 'none'
```

The page can still contact its own address only so it can load the engine.
Nothing in the code ever sends log data anywhere.

**The page counts its own network activity.** The stats bar shows how many
data requests the page has made since it loaded, or requests of any kind to
another site. It should read 0 no matter what file you open, and you can
confirm that in your browser's developer tools. This counter cannot see
requests made from inside the workers; those are covered by the policy above.

**Nothing from outside.** No analytics, no externally hosted scripts or fonts.
Everything the app needs is part of the build, and (M4) it will keep working
offline after the first visit.

The only things bytesift ever writes are in the browser's private storage:
unpacked gzip files, sample files, and (M4) saved indexes. A storage panel
(M4) will show how much space each one uses and let you delete them. Log
content is never written to the browser console or included in error messages.

## Browser support

bytesift aims at the current desktop versions of Chrome, Edge, Firefox and
Safari, and uses only features all four have. I checked the first version of
each browser to support each feature against MDN's compatibility data and
caniuse in November 2026:

| Feature | What bytesift uses it for | Chrome, Edge | Firefox | Safari |
| --- | --- | --- | --- | --- |
| WebAssembly vector instructions (SIMD) | Running the engine's fast search paths | 91 | 89 | 16.4 |
| Workers that load modules | The coordinator and the shards | 80 | 114 | 15 |
| Built-in gzip decompression | Opening gzipped files | 80 | 113 | 16.4 |
| Writing private storage from a worker, with synchronous calls | Unpacked copies, samples, saved indexes | 108 | 111 | 16.4 |
| Named locks (Web Locks) | One writer at a time for stored copies | 69 | 96 | 15.4 |

So the minimums are **Chrome and Edge 108, Firefox 114 and Safari 16.4**.

Chrome is the subtle one. It first offered the private-storage write handle
in version 102, but until version 108 some of its calls (closing, flushing,
resizing) were asynchronous. bytesift calls them synchronously, as the final
standard says, so on Chrome 102 to 107 a write could be marked complete
before it really was. That's why the minimum is 108, not 102.

Safari has one open question. The coordinator starts the shards from inside a
worker. WebKit's bug tracker has reports of this failing in Safari 16.4 and
16.5, and a 2026 report of module workers started inside workers failing when
a service worker controls the page, which matters for offline support in M4.
It works in the WebKit 26.6 engine I tested with, so current Safari looks
fine, but until it is tried on real older Safari versions, treat 16.4 as the
minimum for the features and not yet as a promise for the whole app. If it
turns out to fail, the fix is for the page to start the shards and hand each
one a direct line to the coordinator.

From M4, automated tests run in all three browser engines.

I've left some things out on purpose: shared memory between workers (it needs
special server headers), Chrome's own file-picker API (other browsers don't
have it), and GPU computing. Phones are not supported in the first release,
because mobile browsers allow each tab far less memory.

## Measuring speed honestly

Speed claims are easy to inflate, so I hold bytesift to a few rules.
Every published number is measured, never estimated. Every test file can be
recreated exactly from a seed. And every comparison is against a fair
alternative: a plain TypeScript version built the same clever way, not a
deliberately slow one. I only put numbers in the README that I've actually
measured, including the ones where bytesift loses.

I compare four setups:

| Setup | What it is |
| --- | --- |
| TypeScript baseline | The same design written in plain TypeScript |
| Engine, one shard | The Rust engine in the browser, on one core |
| Engine, all shards | The Rust engine in the browser, on every core |
| Native | The same engine as a command-line tool, to show what running in a browser costs |

The test files all come from the sample generator: JSON lines at 100 MB, 1 GB
and 5 GB; logfmt at 1 GB; CSV at 1 GB with about 2% of records spanning
several lines; and the 1 GB JSON-lines file gzipped.

What I measure:

1. Opening and indexing a file, both fresh after a browser restart and again
   straight after.
2. A search on stored fields only: `status >= 500 AND latency_ms > 1200`.
3. A text search: `message CONTAINS "timeout"`.
4. A pattern search combined with a field: `path =~ "^/api/v2/pay" AND level == "ERROR"`.
5. Any of several words: `"reset" OR "refused" OR "timeout"`.
6. The same kind of search matching very few, some, and half of all lines.
7. How long it takes lines to appear after jumping to a random spot.
8. Total memory used once everything has settled.

Each test runs three times to warm up, then ten times for real. I report the
typical (median) result and the slow end (95th percentile). Every saved result
records the machine, the browser and version, and the exact code version, and
lives in `benchmarks/results/`.

## The sample outage

`bytesift-gen` creates realistic log files that come out identical, byte for
byte, every time you give it the same seed. I wrote it for two reasons: the
speed tests need repeatable files, and anyone trying bytesift should be able to
load a sample and solve a realistic incident in three searches. The same Rust
code runs on the command line and, later, inside the web app.

To keep the output identical everywhere, it uses its own small random number
generator (SplitMix64) rather than a library that might change between
versions. It never reads the clock: every timestamp counts from a fixed start
time, 2026-11-28 at 08:00 UTC. And it never relies on anything whose order
could vary between runs. A test checks that the same seed always produces the
same bytes.

Today (M1) it produces six hours of ordinary background traffic. In M4 it will
tell a story. Over a six-hour window, five services (`api-gateway`,
`payments`, `ledger`, `auth` and `healthcheck`) handle normal daily traffic
with the usual scattering of errors. Three hours and eight minutes in, a new
version of `ledger` starts rolling out. Four minutes later, ledger's pool of
database connections runs out (`pool exhausted: 50/50 in use`), and its slowest
responses go from about 40 milliseconds to 3 seconds. A minute after that,
`payments` starts logging `upstream timeout after 3000ms (ledger)` and the
gateway starts returning 502 errors for payment requests. Half an hour later
the release is rolled back, and things recover over about five minutes.

After loading the sample, the app will suggest three searches that walk you to
the cause:

1. `status == 502` shows the spike on the histogram.
2. `service == "payments" level == "ERROR"` shows the payment errors all
   blaming ledger.
3. Looking at `ledger` just before the spike shows the deployment, then the
   exhausted connection pool. That's the cause.

The sample generator writes the same events as JSON lines, CSV or logfmt, at
any size; a gzipped file is one of them compressed with `gzip`.

## Milestones

I've split the work into four milestones. Each ends with a check that has
to pass before I start the next one. The first milestone deals with the
biggest unknown, how fast browsers can actually read a local file, before anything
else depends on the answer.

```text
┌──────────────────────┬──────────────────────┬──────────────────────┬──────────────────────┐
│ M1                   │ M2                   │ M3                   │ M4                   │
│ Foundations          │ Indexing and viewing │ Searching            │ Polish and proof     │
├──────────────────────┼──────────────────────┼──────────────────────┼──────────────────────┤
│ Project set-up       │ Stored field values  │ Reading searches     │ Sample outage        │
│ Coordinator + shards │ Block summaries      │ Answering from memory│ Speed test panel     │
│ Line index           │ logfmt and CSV       │ Quick text check     │ Saved indexes        │
│ Gzip support         │ Safe CSV splitting   │ Result sets          │ Storage panel        │
│ Custom scrolling     │ Field picker         │ Histogram            │ Tests in 3 browsers  │
│                      │                      │                      │ Several files at once│
│                      │                      │                      │ Counting by field    │
│                      │                      │                      │ Gzip in 3 browsers   │
├──────────────────────┼──────────────────────┼──────────────────────┼──────────────────────┤
│ Done when:           │ Done when:           │ Done when:           │ Done when:           │
│ file reading speed   │ a 2 GB file scrolls  │ searches give the    │ measured results     │
│ is measured in       │ smoothly in all      │ same answers as the  │ are published in     │
│ Chrome, Firefox and  │ three browsers       │ TypeScript baseline  │ the README           │
│ Safari               │                      │ on every test file   │ and merged files and │
│                      │                      │                      │ counts agree with    │
│                      │                      │                      │ the baseline         │
└──────────────────────┴──────────────────────┴──────────────────────┴──────────────────────┘
```

CSV and gzip support are both in the first release. Gzip comes first, in M1,
because it affects how files are read at the most basic level. CSV comes in
M2, alongside logfmt.

### Milestone 1 results

M1 is done. I closed it on the browsers I could measure on real hardware,
Chrome and Edge on Windows, with Firefox and Safari still to be measured on a
real machine. The saved reports are in `benchmarks/results/`.

On an 8-core Windows machine with 32 GB of memory, reading a 1 GB file that
was already in the operating system's cache:

| How the file was read | Chrome | Edge |
| --- | --- | --- |
| Native command-line tool, for comparison | 2,223 MB/s | 2,223 MB/s |
| `stream()`, 8 workers | 2,175 MB/s | 1,967 MB/s |
| `slice().arrayBuffer()` in 4 MB pieces, 8 workers | 1,341 MB/s | 729 MB/s |
| `FileReaderSync`, 8 workers | 1,394 MB/s | 1,126 MB/s |
| `stream()`, 1 worker | 951 MB/s | 295 MB/s |

All figures are the typical (median) of 10 runs. Three things came out of it:

- **Reading through the browser costs very little.** With streams, Chrome
  reaches about 98% of the native tool's speed, and Edge about 88%.
- **Streams are the better way to index.** `stream()` beat 4 MB slices by 62%
  in Chrome and by more than 2.5 times in Edge, and it was steadier too:
  Chrome's stream runs all finished within 441–514 ms, while Edge's slice
  runs ranged from 1.2 to 2.7 seconds. So shards now read
  their slice as a stream. Measured through the app itself on a 512 MB file
  in a test environment, indexing got faster in every engine I could run:
  from 582 to 979 MB/s in Chromium, 338 to 452 MB/s in Firefox, and 384 to
  399 MB/s in WebKit. Fetching lines for the screen still uses
  `slice().arrayBuffer()`, which suits small reads at scattered positions.
- **Reading from a copy in the browser's private storage is slower,** in
  every combination I measured, so it is no longer a fallback for slow file
  reading. Stored copies are used only where they're needed: for gzip files.

These are from a second, clean run. In a first run, Edge was much slower
than Chrome on the same machine although both use the same engine, which
pointed to background activity rather than the browser. The re-run confirmed
it: Edge's stream speed rose from 1,265 to 1,967 MB/s, while its slices stayed
slow and erratic. Both runs pointed the same way, and the first is kept in the
git history of `benchmarks/results/`.

### Milestone 2 results

M2 is done. As with M1, I closed it on Chrome and Edge on real hardware, with
Firefox and Safari still to be measured on a real machine. The saved reports
are the `scroll-*` files in `benchmarks/results/`.

The test file was 2 GB of generated JSON lines: 11,928,721 records, split
across 8 shards, with 7 fields kept. On the same 8-core Windows machine, with
a 60 Hz display, where each frame has 16.7 ms:

| Measure | Chrome | Edge |
| --- | --- | --- |
| Until scrolling can start | 1,147 ms | 989 ms |
| Until the fields are ready | 4,403 ms | 4,528 ms |
| Frame time, 95% of frames, steady scrolling | 17.0 ms | 17.1 ms |
| Frame time, 95% of frames, fast flings | 17.1 ms | 17.0 ms |
| Frames that missed their slot | 0 | 0 |
| Time to fill the screen after a jump, 95% | 17.1 ms | 17.0 ms |
| bytesift's own work per frame, 95% | 0.5 ms | 0.5 ms |
| Memory for kept fields | 191 MB | 191 MB |
| Memory for the WebAssembly side in total | 221 MB | 221 MB |

The pass marks were 95% of frames within 20.9 ms, a quarter over the display's
frame time, and 95% of jumps filled within 100 ms. Both browsers cleared them
easily. Three things came out of it:

- **Scrolling is limited by the display, not by bytesift.** Every frame landed
  on the display's 60 Hz beat, and bytesift's share of each was half a
  millisecond, about 3% of the time a frame has. There is plenty of room for
  faster displays and slower machines.
- **Jumps feel instant.** Jumping anywhere in the file filled the screen in
  the very next frame, because a page of rows is read straight from the
  sparse index and a small slice of the file.
- **Memory stays within the budget for typical logs.** With seven fields, the
  file costs 16 bytes per record in fields, about 110 MB for each 1 GB of
  these logs. Files of very short lines can go a little over; "What is kept
  in memory" explains why I allow it.

In headless test runs, Chromium and Firefox pass too. WebKit misses at about
26 ms per frame, but bytesift's work there is still under 1 ms per frame;
the time goes into painting in the headless build. I'll check this on a real
Mac before reading anything into it.

### Milestone 3 results

M3 is done: on every test file, bytesift gives the same answer as the
TypeScript baseline to every search, row for row.

The baseline, in `web/src/baseline/`, is a plain TypeScript version of
searching. I wrote it from the rules in this document, "What a condition
means" and the grammar in the appendix, rather than by translating the Rust,
so a mistake in one is unlikely to be repeated in the other. It splits a file
into records, reads every record's fields, and checks each search the
straightforward way, with no memory, block summaries or quick checks. The
gate, `npm run check-baseline` in `web/`, makes the test files, runs each
search through bytesift's command-line tool and through the baseline, and
compares the matching rows. bytesift answers from memory and the quick check
wherever it can, exactly as in the browser, where the same engine runs.

| File | Records | Searches | Rows compared |
| --- | --- | --- | --- |
| Generated JSON lines, 20 MB | 116,510 | 184 | 7,751,226 |
| Generated CSV, 20 MB | 220,661 | 184 | 13,451,063 |
| Generated logfmt, 20 MB | 140,697 | 184 | 9,156,574 |
| Awkward JSON lines | 20,266 | 197 | 1,082,424 |
| Awkward logfmt | 12,069 | 161 | 597,344 |
| Awkward CSV | 6,953 | 161 | 373,417 |

Every search agreed. Each file has a list of conditions covering every
operator and kind of value, about 120 random searches made from them with
AND, OR and NOT, and 17 searches that both must refuse, such as
`status >> 500`. The awkward files, made by the gate itself, have everything
the store and the readers find hard: missing fields and nulls, numbers in
quotes and with spaces around them, floats that 32 bits can't hold, levels in
several spellings, times in every form and far from their block, escapes,
surrogate pairs and a lone half of one, nested objects and dotted keys,
repeated keys, broken records, CSV values with commas, quotes and line
breaks, rows with too few or too many columns, and Windows line endings. Their
first sixty records are plain, so the format is recognised; bytesift detects
it from a file's first lines.

To check the gate can fail, I broke one rule in the engine: `!=` no longer
matched values that aren't numbers. The gate named both searches that
showed it.

Three things the gate doesn't cover:

- **Some regular expressions.** The baseline runs patterns with JavaScript's
  engine, translated to work on bytes the way bytesift's do. That covers
  literals, classes, `\d \w \s \b`, groups, alternation, repetition, anchors
  and a leading `(?i)`, which is what the test searches use. The Rust
  crate's own tests cover the rest.
- **Gzipped files.** Decompressing only changes how the bytes reach the
  engine, not what it does with them, and only the browser does it. In M4,
  the browser tests will open gzipped copies of the test files, including
  ones made of several joined pieces, and check they give the same counts
  as the plain files.
- **The browser itself.** The gate uses the command-line tool, which runs
  the same engine. The browser tests in Chromium, Firefox and WebKit check
  that searches give the command-line tool's counts.

## Risks

The biggest risk is simply how fast browsers can read a local file. Text
searches can never be faster than that, and the speed may differ a lot between
browsers. That's why I measure it in M1, before building anything on top of it.

| What could go wrong | What it would mean | What I'd do |
| --- | --- | --- |
| Firefox or Safari reads local files much more slowly than Chrome | Slower indexing and text search there | Run the speed test on real machines for both; lean on searches answered from memory |
| A browser mishandles gzip files made of several joined pieces | Rotated log files open only partly | Test such files in every browser; if needed, unpack them with my own Rust code instead |
| Not enough private storage for a large unpacked gzip file | Big compressed files can't be opened | Check the space first, say clearly how much is needed, and let people clear old copies |
| The CSV guess is often wrong on unusual files | Some shards redo their work | The check makes the result correct regardless. On a 64 MB test file of 300 KB quoted values with no quotes inside them, one cut moved and the file still opened in about 0.2 s in Chromium. If real files make many cuts move, count quotes first instead |
| bytesift picks unhelpful fields to keep in memory | Searches on other fields are slower | Show the chosen fields after opening, and make them easy to change |
| Starting eight engines takes noticeable time | Slower first open | The engine is compiled once and shared with every shard (already done) |
| Safari limits memory or the number of workers more tightly | Large files fail in Safari | Use fewer shards and smaller buffers in Safari; test a 5 GB file there in M4 |

## Yet to decide

These are choices I haven't made yet, and what each one depends on.

**How many shards a file should get.** Right now files under 32 MB get one
shard and everything else gets one per core. A smoother rule, scaling the
number of shards with file size, might open medium-sized files faster. I'll
decide once M1's measurements show where starting a worker stops being worth
it.

**Whether to handle free-form text logs better.** Plain `.log` files with no
structure can only be searched as text for now. A later version could let
people describe their own line format with a pattern, so fields can be pulled
out of any log. It's useful, but not needed for the first release.

**Which CSV files to accept beyond the standard.** Right now a CSV file must
use commas, double quotes and a header row. Files separated by tabs or
semicolons, and files with no header, are common in practice. Supporting them
means guessing the separator and whether the first row is a header, and both
guesses can be wrong in ways that are hard to notice. I'll decide once
field reading (the next step) shows how much a wrong guess would hurt.

**Whether saved indexes are on by default.** Saving an index makes reopening a
file nearly instant, but it leaves a summary of the file in the browser's
storage. That's convenient for most people and unwelcome for some. Turning it
on by default with a clear way to delete it, or off by default with a clear way
to enable it, are both reasonable. I'll decide when I build it in M4.

**Whether counting becomes part of the search language.** For now, counting
is picked on screen, next to the search. Writing it into the search, as in
`level == error | count by service`, would let people save and share it, but
it turns the search language into a small query language, with all the
grammar and checking that brings. I'll decide once the panel has been used on
real incidents.

**How far apart files can be and still be merged.** Merging by time assumes
the files' clocks agree. Servers' clocks drift, and some logs are written in
local time with no zone. A setting to shift one file's times by a fixed
amount would fix most cases. I'll decide whether it's needed once I've
merged real logs from a few machines.

## Rules to keep

A few things are easy to break by accident and expensive to notice late, so
I hold to these rules.

**One definition of a record.** The code that builds the index and the code
that finds a record again must agree on what counts as one: text up to a line
break (outside quotes, for CSV) that is not empty, with a trailing carriage
return removed. If one changes, the other must change with it. The tests named
`locate_then_find_records_round_trips_every_row`, one for lines and one for
CSV, will catch a mismatch.

**No log data on the page itself.** Only the decoded text of the lines
currently on screen, cut to a sensible length, is ever sent to the page.

**No inline styles in page templates.** The security policy blocks style
attributes written into the page's HTML. Fixed sizes belong in CSS classes;
values that change, such as a row's position, are set from code, which the
policy allows.

**No network after load.** After opening any file, the network-request counter
must still read 0.

## Appendix: the search grammar

This is the exact grammar the search reader follows. Words in quotes are
written literally; braces mean "repeated any number of times"; square
brackets mean "optional". Keywords (AND, OR, NOT, CONTAINS, ICONTAINS, IN and
EXISTS) can be written in any case, and are never read as a word or a plain
field name.

```text
query      = or_expr ;
or_expr    = and_expr { "OR" and_expr } ;
and_expr   = not_expr { [ "AND" ] not_expr } ;     (* side by side means AND *)
not_expr   = "NOT" not_expr | atom ;
atom       = "(" or_expr ")" | predicate | term ;
predicate  = field cmp value
           | field ( "CONTAINS" | "ICONTAINS" ) string
           | field ( "=~" | "!~" ) string             (* regular expression *)
           | field "IN" "(" value { "," value } ")"
           | field "EXISTS" ;
cmp        = "==" | "!=" | ">" | ">=" | "<" | "<=" ;
field      = "@ts" | name { "." name } | "`" { any - "`" } "`" ;
name       = name_char { name_char } ;               (* letters, digits, _ - @ $ *)
value      = number | duration | "true" | "false" | string ;   (* after @ts: any time *)
number     = [ "-" ] digits [ "." digits ] [ ( "e" | "E" ) [ "+" | "-" ] digits ] ;
duration   = number ( "ms" | "s" | "m" | "h" ) ;
term       = string | word ;                        (* searched for anywhere in the record *)
word       = any characters up to a space or one of ( ) " ` , = ! < > ;
string     = '"' { any - '"' | '\"' | '\\' } '"' ;   (* other backslashes stay as written *)
```
