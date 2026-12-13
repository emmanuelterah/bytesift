# bytesift — Architecture

- **Status:** M1 to M3 done, M4 under way: counting by field is done, and several files open, search and count as one list in time order (13 December 2026).
- **Companion docs:** [`README.md`](../README.md) (the results and how to try it),
  [`CONTRIBUTING.md`](../CONTRIBUTING.md) (the rules every change follows) and
  [`benchmarks/README.md`](../benchmarks/README.md) (how the speed tests are run).
- **Decision records:** [`docs/adr/`](adr/README.md), one short file per significant choice.
- **Scope:** how bytesift is put together, why I built it this way, what I measured, and
  what's still open. Where something is planned but not built yet, I've marked the
  milestone it belongs to, like (M4). Section numbers, like §6.5, point within this
  document.

I've tried to make it readable start to finish by someone new to the project, and still
useful as a reference afterwards.

---

## 1. What bytesift is for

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

### 1.1 The promise

> **Whatever bytesift answers, from memory or from the raw text, on one core or eight, it
> gives exactly the rows a plain reading of the file would. And the file never leaves your
> machine.**

Everything else in this document serves one half or the other. The gate in §13.3 checks the
first half on every test file; the security policy in §9 enforces the second.

### 1.2 Targets for the first release

| Target | Where it stands |
| --- | --- |
| Open a 1 GB file (JSON lines, logfmt or CSV, plain or gzipped) and start scrolling within a few seconds | A 2 GB file scrolls after about 1 s in Chrome and Edge (§13.2) |
| Answer simple searches like "status at least 500 and slower than 1.2 seconds" in well under a tenth of a second | 7 ms on 2.9 million records, one core (§6.5) |
| Run free-text searches as fast as the disk can be read, on every core | 0.11 s for 500 MB on two cores, from the operating system's cache (§6.6) |
| Stay under about 150 MB of memory for 1 GB of typical logs | About 120 MB; files of very short lines go up to about 156 MB (§5.3) |
| Work in current Chrome, Edge, Firefox and Safari, with no special server set-up | Measured in Chrome and Edge; Firefox and Safari on real machines in M4 (§10) |
| Make no network requests after the page has loaded, in a way anyone can check | Blocked by the security policy and counted on screen (§9) |
| Open several files at once, such as a few services' logs from one incident, as one list in time order | Planned for M4 (§5.5) |
| Count a field's values among a search's matches, such as errors by service | Planned for M4 (§6.8) |

### 1.3 What matters most

When two of these pull in different directions, the higher one wins. A search that memory
can't settle exactly is read from disk: slower, but right.

| Rank | What | What it means in practice |
| --- | --- | --- |
| 1 | Privacy | Log data never leaves the machine, and never reaches the console or an error message |
| 2 | Correct answers | Every search gives the rows a plain reading of the file would, checked by an independent version |
| 3 | Responsiveness | The page never freezes: heavy work runs in workers, and the view draws one screen of rows at a time |
| 4 | Bounded memory | Everything that grows with the file has a known cost per record, and everything a file or search can push has a limit |
| 5 | Runs anywhere | Any static web host, four browsers, no server, no install |

### 1.4 Left out of the first release

I've deliberately left these out, to keep the first release about one hard problem done
well:

- following a log file as it grows;
- making sense of free-form text logs beyond plain text search;
- anything involving a server, accounts or syncing.

---

## 2. The big decisions

These choices shape everything else in the design. Each has a short record in
[`docs/adr/`](adr/README.md) with its context, what I chose, and what it costs; the sections
below say how each one plays out.

| Record | Decision |
| --- | --- |
| [ADR-001](adr/001-independent-shards.md) | Splitting the file into one slice per core, each owned by a worker that shares nothing, so no special server headers are needed |
| [ADR-002](adr/002-core-without-browser-code.md) | Keeping the engine free of files, clocks and browsers, so it's tested and timed natively and runs the same on the command line |
| [ADR-003](adr/003-sparse-index.md) | Saving where every 64th record starts, about 1 MB for 8 million lines instead of 128 MB |
| [ADR-004](adr/004-format-decides-record-ends.md) | Letting each format say where a record ends, so CSV values with line breaks stay whole |
| [ADR-005](adr/005-csv-cuts-guessed-then-checked.md) | Guessing CSV cuts so every shard starts at once, then checking them from quote counts, so the result is exact either way |
| [ADR-006](adr/006-gzip-unpacked-once.md) | Unpacking gzipped files once into the browser's private storage, since gzip can't be read from the middle |
| [ADR-007](adr/007-stream-to-index-slice-for-screen.md) | Indexing by streaming, which reached 98% of native speed in Chrome, and fetching screen rows with small slices |
| [ADR-008](adr/008-own-scrolling.md) | Drawing the scrolling and the scrollbar myself, since browsers can't draw an element tall enough for millions of lines |
| [ADR-009](adr/009-keep-useful-fields-in-memory.md) | Copying up to eight useful fields into compact columns with block summaries, so most searches never touch the disk |
| [ADR-010](adr/010-fields-in-a-second-pass.md) | Filling those fields in a second pass, so a file can be scrolled after the fast index alone |
| [ADR-011](adr/011-short-lines-may-exceed-memory-budget.md) | Letting files of very short lines go slightly over the memory budget, rather than dropping fields without saying so |
| [ADR-012](adr/012-hand-written-search-reader.md) | Writing the search reader by hand, the only option that pointed at the exact word of every mistake |
| [ADR-013](adr/013-standard-form-sent-to-shards.md) | Sending searches to shards as their standard text, so there's only one reader to keep correct |
| [ADR-014](adr/014-matches-as-bits-per-shard.md) | Keeping each shard's matches as one bit per row, so nothing ever merges millions of row numbers |
| [ADR-015](adr/015-regex-crate-cut-down.md) | Using the `regex` crate cut down to what logs need, over the smaller but far slower `regex-lite` |
| [ADR-016](adr/016-answers-checked-against-baseline.md) | Checking every answer against a plain TypeScript version written from these docs, not from the Rust |
| [ADR-017](adr/017-security-policy-in-the-page.md) | Writing the security policy into the page itself, so the browser enforces privacy on any host |
| [ADR-018](adr/018-browser-minimums.md) | Supporting Chrome and Edge 108, Firefox 114 and Safari 16.4, the first versions with every feature used |
| [ADR-019](adr/019-graphite-and-porcelain.md) | One design system in two appearances, with colour kept for meaning and the log in a bundled typeface |
| [ADR-020](adr/020-a-page-for-each-part.md) | A page each for the lines, the timeline and the file, so no part is squeezed on a small window |
| [ADR-021](adr/021-finishing-pass.md) | Headline figures on the timeline, a search field that colours and completes, a welcome screen and a mark |

---

## 3. How the pieces fit together

bytesift runs on three levels. The page itself (the main thread) only draws
the screen and reacts to input. Behind it, one *coordinator* worker is in
charge of the open file. Behind that sit the *shards*, which do the heavy
work. A worker is a background thread the browser lets a page run; each shard
is one, owns one slice of the file, and runs its own copy of the Rust engine,
compiled to WebAssembly (the format browsers use to run compiled code).

```text
┌──────────────────────────────────────────────────────────────────────┐
│ The page (SolidJS)                                                   │
│ Top bar, page control, search field; the Lines, Timeline, File pages │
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

### 3.1 Where things live in the repository

The Rust code lives under `crates/` and the web app under `web/`. The Rust
engine has no browser code in it, so it can be tested and timed like any
ordinary Rust library.

```text
bytesift/
├─ crates/
│  ├─ bytesift-core/     the engine
│  │   ├─ src/index.rs       record index, for lines and CSV
│  │   ├─ src/csv.rs         CSV record starts mid-file, and CSV fields
│  │   ├─ src/fields.rs      one record's fields, in any format
│  │   ├─ src/json.rs        JSON field reader
│  │   ├─ src/logfmt.rs      logfmt field reader
│  │   ├─ src/time.rs        reading and writing timestamps
│  │   ├─ src/level.rs       log levels
│  │   ├─ src/schema.rs      choosing the fields to keep
│  │   ├─ src/columns.rs     kept fields and block summaries
│  │   ├─ src/pages.rs       arrays that grow a page at a time
│  │   ├─ src/format.rs      recognising the file format
│  │   ├─ src/query/         reading searches
│  │   └─ src/search/        running searches, and counts over time
│  ├─ bytesift-wasm/     connects the engine to the browser
│  ├─ bytesift-cli/      the same engine as a command-line tool
│  └─ bytesift-gen/      makes realistic sample logs
├─ web/
│  ├─ src/ui/            what you see on screen
│  ├─ src/fonts/         the log typeface and its licence
│  ├─ src/workers/       the coordinator and the shards
│  ├─ src/protocol/      the messages they send each other
│  ├─ src/bench/         the file-reading speed test page (bench.html)
│  ├─ src/baseline/      a plain TypeScript version of searching: the check on
│  │                     bytesift's answers, and (M4) for fair speed tests
│  └─ scripts/           the engine build, the gate that compares answers, and
│                        the check of the built site in three browser engines
├─ scripts/              checks run by CI, like the line-length check
├─ benchmarks/           speed tests and their results
└─ docs/                 this document
```

The engine leans on a few well-established Rust libraries: `memchr` for
finding characters in text very quickly, `regex` for pattern search, and
`wasm-bindgen` to talk to the browser. It does
not use a general JSON parser on the hot path; a small purpose-built reader
pulls out just the fields it needs. The web app uses Vite, SolidJS, TypeScript
and Tailwind.

---

## 4. Opening a file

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
   file to be recognised as CSV. There's no way yet to override the guess.
4. **The useful fields are chosen.** From the records in the first megabyte
   (up to ten thousand), bytesift picks up to eight fields worth keeping in
   memory: a timestamp, a log level, numbers that appear in nearly every
   record, and text fields that only take a limited number of values, such as
   service names. §5.1 has the exact rules. You can
   change the choice with the field picker.
5. **The file is split.** The file is divided into equal slices, one per CPU
   core, up to eight. Each cut is then moved forward to the start of the next
   record, so no record is ever split between two shards (for CSV, see
   §4.2). Files under 32 MB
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
   unbounded memory. The Lines page shows progress, and the File page the
   fields and their memory. Rows fetched before the fields were ready are
   fetched again.

Reading fields costs about twenty times as much per byte as finding where
records end, so doing both in one pass made opening four times slower: a
500 MB CSV took 1.5 seconds before anything could be scrolled. Reading the
file twice costs a little more in total, but scrolling starts as soon as the
fast index is done. Fields only matter for the columns, the level colours,
the field picker and searching, none of which you need in the first second.

Blank lines are ignored throughout: they are not counted and never appear in
the view. The code that builds the index and the code that later finds a line
follow exactly the same rule, so they can never disagree.

### 4.1 Where a record ends

| Format | A record ends at | Notes |
| --- | --- | --- |
| JSON lines | each line break | JSON does not allow raw line breaks inside values, so this is always safe |
| logfmt | each line break | Values can be quoted, but never across lines |
| CSV | a line break outside quotes | A quoted value may contain line breaks, so plain line breaks are not enough |

### 4.2 Splitting a CSV file safely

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

### 4.3 Reading field values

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
600–660 MB/s on one core natively, for all three formats. Storing the kept
fields is slower, and §5.3 has what that costs in the browser.

### 4.4 Gzipped files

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
together. These need testing in every browser; see §14.

---

## 5. What is kept in memory

Each shard keeps three things:

- **The line index:** the position of every 64th record.
- **Field values:** one compact array per chosen field, with one bit per
  record marking where a value is missing or couldn't be read.
- **Block summaries:** the records are grouped into blocks of 4,096. For each
  block, bytesift notes the earliest and latest timestamp, the smallest and
  largest value of each number field, and which log levels appear. A search
  for errors after 14:00 can then skip whole blocks without looking inside
  them.

### 5.1 Which fields are kept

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

### 5.2 How values are stored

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

### 5.3 What it costs, measured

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
The File page shows what the kept fields cost, so the trade is in plain view.

Storing fields is the slow part. On one core, reading every record's fields
runs at 390 MB/s natively for JSON lines and 230 MB/s for CSV, whose records
are half as long; WebAssembly manages about two-thirds of that. On an
eight-core Windows machine in Chrome, a 500 MB CSV took 1.5 seconds with
fields stored in the same pass as indexing, against 0.37 seconds for the
index alone. That is why fields are now filled in a second pass (step 8
in §4). On the eight-core Windows machine, a 2 GB file of JSON lines can be
scrolled after about one second, and its seven fields are ready about four
and a half seconds after that, in both Chrome and Edge. §13.2 has the
details.

I checked every stored value against a fresh read of its record, for every
record of generated JSON lines and CSV files, along with every block summary.
In the browser, the values each engine shows match the command line's on
every row checked, in Chromium, Firefox and WebKit.

### 5.4 Saved indexes

A file can be remembered: each shard's index and stored fields are saved in
the browser's private storage, and opening the same file again restores them
instead of reading it (ADR-026). Nothing is saved unless someone asks, with
"Remember this file" on the File page, because the stored fields are real
values from the log. "Forget this file" and the storage panel (§9) delete
them.

The core writes a shard as bytes and reads them back
(`bytesift_core::saved`): its index, then each kept column with its missing
markers and statistics, then the block summaries, after a tag and a version
and before a checksum. Restoring refuses bytes of another version, bytes that
fail the checksum, and any length larger than the bytes left, so damaged bytes
can't ask for huge memory. A test saves and restores a store with every kind of
column, a widened number column and values that couldn't be stored, compares
every cell, summary and statistic, and checks that damaged, cut short and
foreign bytes are refused.

A saved index is labelled by the file's name, size and modification time,
like an unpacked copy, and used only if a hash of the file's first and last
64 KB still matches. It's written under a named lock: each shard's bytes, then
the file's details, each flushed, then a "complete" marker with every part's
size. It's read under the same lock, shared, and used only if the marker, the
sizes, the versions and the hash all check out. A saved index that won't
restore is deleted, and the file is read as usual. Choosing other fields for a
remembered file saves it again.

On a 500 MB file of JSON lines (2,912,227 lines), in headless Chrome on two
cores, opening and storing its fields took 2.4 s; remembering it wrote
44.5 MB in 0.9 s; reopening it took 0.4 s, 139 ms of that restoring its two
shards, and every search gave the same matches. Restoring has one cost:
each shard copies the saved bytes into its engine before building the columns,
so the engine reserved 91.9 MB instead of 51.8 MB. Later work reuses that
memory, but it's never given back. Restoring a column at a time would avoid it.

### 5.5 Several files at once

During an incident the evidence is often spread over a few files: one per
service, or one per server. bytesift opens several at once, up to 16, and
shows them as one list in time order, with each line marked with the file it
came from (ADR-024). Several can be picked or dropped together, and Add file
adds more to those open.

Each file opens exactly as a single file does, with its own index, kept
fields and block summaries, so files of different formats can be mixed: a
JSON lines file from one service next to a CSV export from another. The
shards are shared out between the files by size, about one per core in all
and at least one each.

The order follows one rule: repeatedly take the next line of whichever file's
next line has the earliest time, and on a tie, the file opened first. A line
without a time takes the time of the line before it in its file, and lines
before a file's first time take that first time. So each file keeps its own
order, and the files are interleaved by time. The times come from each file's
kept timestamp field, so several files show once their fields are stored and
their lines placed; a single file still shows as soon as it's indexed.

Logs are almost always written in time order already, so the coordinator
doesn't read every line's time. A merger in the core works from each block's
latest and last time, and where a whole block of the file it's taking from
comes before every other file's next line, it places the block without
reading its lines' times. It asks the shards for times only where files
overlap. The result is a byte a line, saying which file each line comes
from, plus each file's count every 4,096 lines, so finding a line scans at
most 4,096 bytes. In any stretch of the order a file's lines follow each
other, so a page of lines takes one request per file.

A file can't be placed by time if it has no timestamp field, no line whose
time can be read, or more than 1 in 100 timed lines going back in time.
Such a file comes after the others, whole, in the order opened, and the File
page says why. Lines whose times the column couldn't store, more than about
24 days from their block's first time, count as untimed.

The columns are joined by name. Each file's time field shares the first
column and its level field the second, named after the first file's; other
fields share a column when their names match, and a file without one shows
it empty.

A search runs on every file with the same text, each file reading it
against its own fields (ADR-025). It's refused only if every file refuses
it; a file that can't run it, as `@ts` without a timestamp field, has no
matches, the same rule as a condition on a field a file doesn't have.
Matches show in the same merged order: each shard sends its matches as bits,
and the core picks those lines out of the merged order, a byte per match.
The timeline spans every file's times on one scale and adds up their bars,
with a file's lines counted as untimed if it has no kept times. Counts add up
every file's, and a file that can't count the field named counts its lines
as without it.

Choose fields lists every file's fields by name. Keeping one keeps it in each
file that has it; the time column keeps each file's own timestamp field and
the level column its own level field, whatever they're called.
---

## 6. Searching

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

### 6.1 The edge cases

A few rules decide the edge cases:

- If a record doesn't have the field, the condition is false. That includes
  `!=`. To find records missing a field, use `NOT field EXISTS`.
- Comparing a number field with a number written as text, like `"500"`, works
  as you would expect. Durations such as `2s` or `150ms` compare against
  number fields in milliseconds.
- `==` and `CONTAINS` care about upper and lower case. `ICONTAINS`, and regular
  expressions starting with `(?i)`, do not.
- Selecting a time range on the timeline adds an `@ts` condition to the search.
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

### 6.2 How a search is read

I wrote the reader by hand rather than with a parser library. In a trial, I
built the same part of the grammar three times, with `nom`, with `winnow` and
by hand, and gave each the same ten broken searches. Only the hand-written
one pointed at the exact word every time and said what was wrong in plain
words. The libraries reported a position with a generic or internal message,
and one quietly read `12xs` as the number 12 followed by the word "xs". The
hand-written reader also compiled the smallest, and it needs no dependency.

Reading takes three steps. The text is split into tokens: brackets,
operators, quoted text, names in backticks and bare words. The tokens are
read into a tree by following the grammar in Appendix A. Then the tree is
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

### 6.3 What a condition means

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

### 6.4 How a search runs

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

The exact grammar is in Appendix A.

### 6.5 Answering from memory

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

### 6.6 Searching the raw text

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

### 6.7 The timeline

The timeline counts lines, or a search's matches, over time, from the kept
timestamp field: the one `@ts` stands for. Each shard counts its own rows
from memory, skipping blocks whose time range falls outside the timeline,
and the coordinator adds the counts up. Error and fatal lines are counted
apart.

The coordinator first finds the file's earliest and latest time from the
block summaries, then picks the narrowest round bar width (1 second, 5
seconds, a minute, 15 minutes, an hour, a day and so on) that covers them in
at most 120 bars. Bar edges then fall on whole seconds, minutes or hours, and
the time axis stays the same when a search is shown, so bars line up.

The chart is drawn to be read, not just seen:

- **The answer comes first.** Three figures sit above the chart: how many
  lines or matches, and what share of the file; the busiest bar, with its
  count and share; and the share of errors, in red when there are any.
  They say in a glance what the bars show in detail (ADR-021).
- **Bars are a soft body with a firm top.** The top edge carries the count,
  so neighbouring bars of nearly the same height still read apart.
- **Counts have a scale.** Three gridlines mark zero, half and the top, at a
  round number: 1, 2, 2.5 or 5 times a power of ten, written as `12.5k`.
- **Time has a scale.** Ticks fall on round times, about one per 90 pixels,
  with the date and the bar width written once underneath.
- **Errors get their own lane,** on their own scale, under the bars. Errors
  are usually well under 1% of lines, so on the lines' scale they vanish.
- **A search's matches are the bars, on their own scale,** in the accent
  colour, and the whole file stays behind them as a faint dashed outline of
  its shape. The outline has no scale of its own, so it can't be misread as
  counts.
- **One line says what's under the pointer:** the bar's time, its count, the
  file's count for comparison, and its errors. With nothing under the
  pointer, it gives the total and the busiest time. The arrow keys move along
  the bars, so the same reading works from the keyboard.

When a search finishes, the bars change from the file's counts to the
matches' in one spring-eased movement of about a third of a second: the
matches settle out of the file's shape. It's the screen's one defining
moment; under reduced motion it's an instant change.

On its own page the chart takes all the height the window gives it: the
error lane gets about a fifth, the bars the rest, with gridlines every fifth
or quarter of the scale when there's room, always at whole numbers. While a
search is shown, Show the matching lines goes to the Lines page.

Dragging across the bars, or pressing Enter on one, adds a range to the
search, such as
`@ts >= "2026-11-28T09:10:00.000Z" AND @ts < "2026-11-28T10:25:00.000Z"`.
What was in the search box goes in brackets, so an OR in it can't swallow
the range. A second drag replaces the range rather than adding another, and
"Clear time range" takes it away. A range on a search is a narrower search,
so it only checks the earlier matches, usually settling them from memory.

The timeline needs the timestamp field kept in memory. If it isn't, because
the file has none or it was left out in the field picker, the timeline
says so instead of reading the file, in a placeholder of the same height so
nothing below it moves. Lines without a time are counted and shown as a
number beside the date.

### 6.8 Counting by field

Searching finds the lines; counting says what they have in common. Clicking a
column's name above the rows, a field's name in a record's details, or Count
beside any field in Choose fields shows that field's most common values among
the matches on screen (or every line, with no search), with how many lines
have each, such as errors by service. Twenty values are shown at most, with
the rest added up as "other", and lines without the field as "No value".
Clicking a value adds it to the search, so `level == "ERROR"` becomes
`level == "ERROR" AND service == "ledger"`; clicking No value adds
`NOT service EXISTS`. While the panel is open, the field is counted again
each time a search finishes or is cleared, so the counts always describe the
lines beside them.

Values are grouped the way `==` compares them (ADR-023): a value that reads as
a number is that number, so `500`, `"500"` and `5e2` are one value, and any
other value is its decoded text. That way the search a click adds finds the
lines that were counted. Values that read as times are the exception: they're
grouped by their text, while `==` compares them as times, so a click can find
a few more lines than were counted.

A kept field is counted from memory wherever memory holds the value exactly:
text and small numbers always, 32-bit floats in blocks where none was rounded,
and levels that were written one way only. Each shard counts the codes of its
matching rows, which takes a few milliseconds even for millions of lines.
The rest of the rows (all of them for a field that isn't kept, or a time
field) have their records read, the same way a search reads the rows it can't
settle, with a progress line. For numbers, the panel also shows the smallest,
largest and average value, when at least half the lines with the field hold a
number.

Each shard counts at most 100,000 distinct values; past that, lines with a new
value are added up as uncounted and the panel says the counts are partial,
rather than letting memory grow without limit. Shards send every value they
counted, and the coordinator adds them up. The gate checks every value of
every count against the baseline, as it does for searches (§13.3).

---

## 7. How the parts talk to each other

The page, the coordinator and the shards communicate only by sending messages.
Every message type is written down in one place, `web/src/protocol/`, and all
three sides use the same definitions, so a change in one place shows up as an
error everywhere it matters. The page only ever talks to the coordinator; the
coordinator is the only thing that talks to shards.

`web/src/protocol/messages.ts` is the source of truth: every message is
defined there, with a short note on each field. This is the set as built.

**Page to coordinator.** Each request carries an `id`, and its replies carry
the same one.

| Request | What it asks for | Replies with |
| --- | --- | --- |
| `open` | Open these files, or add them to those open | `progress`, then `opened`; for one file, the fields follow as `fieldsProgress` and `fieldsReady`; for several, they're stored and the lines placed first, and `fieldsReady` follows at once |
| `rows` | Up to 200 rows from a position, in the file or in a finished search's matches | `rows` |
| `search` | Run this text, replacing any search still running | `searchStarted`, `searchCleared` or `searchMistake`; then `searchProgress` and `searchDone` |
| `histogram` | Rows, or a search's matches, over time in at most this many bars | `histogram`, or why there is none |
| `count` | Count a field's values among every row or a search's matches, replacing any running count | `countStarted`; then `countProgress` and `countDone` |
| `setFields` | Keep these fields instead | `fieldsStarted`, then the field messages again |
| `close` | Close the file | — |

Anything that fails replies with `error`, or `searchFailed`, `countFailed`
and `fieldsFailed` for work already under way. Field, search and count
messages also carry a `run` number: each set of fields stored, each search
and each count is a new run, and the page ignores messages from runs it has
replaced. Searches and counts share one numbering, since a shard holds one of
either at a time: a new search stops a count, and a count waits for a search
to finish.

**Coordinator to shard.**

| Request | What it asks for |
| --- | --- |
| `init` | Index this slice of the file; it carries the engine, compiled once and shared |
| `storeFields` | Read the slice again and store these fields; a newer run stops an older one |
| `rows` | Rows from a shard-local position, in the slice or in a finished search's matches |
| `search` | Run this standard form, narrowing an earlier run if given, and keep these finished runs |
| `stopSearch` | Stop any unfinished search or count |
| `count` | Count a field's values among the slice's rows or a finished search's matches |
| `timeRange` | The first and last time in the kept timestamp field |
| `timeSummary` | The kept times summarised for merging: lines, timed lines, lines going back, and each block's latest and last time |
| `rowTimes` | The kept times of some lines, for merging where files overlap |
| `histogram` | Count rows, or a search's matches, into bars of this width |

A shard answers with `progress` and `indexed`, `fieldsProgress` and
`fieldsStored`, `rows`, `searchProgress` and `searchDone`, `countProgress`
and `countDone`, `timeRange` and `histogram`, or one of `fieldsFailed`,
`searchFailed`, `countFailed` and `error`. `indexed`
carries the shard's quote count for CSV, which the check in §4.2 needs.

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
and each line to 16 KB of text; the details panel shows the same text, and
says when a record was cut short. And the page ignores any reply that belongs to a
search you have already replaced, so typing quickly never shows stale results.

---

## 8. What you see on screen

The page never touches the log data itself. One module, `engine.ts`, wraps the
conversation with the coordinator and exposes simple values the screen can
react to: progress, the open file's details, and the lines to show.

### 8.1 Scrolling

As ADR-008 explains, the log view does its own scrolling. It
keeps a small set of row elements and reuses them as you move. Its position is
a line number. The mouse wheel, trackpad and keyboard (Page Up/Down, Home, End,
and `j`/`k`) all move it in lines, and the scrollbar maps its position straight
onto the line number, so it behaves the same for a hundred lines or a hundred
million.

Lines are fetched 200 at a time and the most recently used pages are kept,
along with the pages just above and below the view. A line that hasn't
arrived yet shows as a placeholder, so the view never jumps. Jumping straight
to a time or a line number is still to come.

### 8.2 Parts of the screen

The look follows ADR-019: two appearances, graphite and porcelain, switched
in the top bar (the system's appearance is followed, as it changes, until one is
chosen; ADR-022); colour kept for
meaning; the system's own font for the interface, and IBM Plex Mono, bundled
with the app, for log text.

An open file has three pages, Lines, Timeline and File, chosen in the top
bar (ADR-020), so no part has to share the window with another. The search
field sits above Lines and Timeline, since one search drives both. Each page
stays in place while hidden, so coming back finds the same scroll position,
selection and open record. The address's hash names the page, such as
`#timeline`, so the browser's Back button moves between them; changing it
loads nothing.

```text
┌──────────────────────────────────────────────────────────────────────────┐
│ ( bytesift [JSONL] file ( Lines │ Timeline │ File ) (● private) ◐ Open ) │
│ ( search field                         4,812 matches in 9 ms   Search )  │
│   what it cost to find                                                   │
│ ┌ The page chosen above, filling the rest of the window ───────────────┐ │
│ │ Lines: the log table, with the record inspector beside it            │ │
│ │ Timeline: the chart, as tall as the window allows                    │ │
│ │ File: facts, costs, kept fields and the speed tests                  │ │
│ └──────────────────────────────────────────────────────────────────────┘ │
└──────────────────────────────────────────────────────────────────────────┘
```

| Part | What it does |
| --- | --- |
| Welcome screen | With no file open: the mark, one line on what bytesift does, and Open log file, which takes one file or several. Holding files over any part of the page covers it with a drop target |
| Top bar | A capsule of frosted glass with the same edges as the search field. It holds the mark and name; the open file as a chip with its format, name and line count (with several, how many files and their lines), which opens the File page; the page control; a warning capsule saying how many requests have left, shown only if any have; the light and dark switch; Add file, with a file open, to open more alongside it (§5.5); and Open log file, as a quiet capsule, since the welcome screen holds the filled one and with a file open the main action is searching (ADR-022) |
| Page control | Lines, Timeline and File, as a segmented control whose highlight slides to the chosen page. The arrow keys move between pages |
| File page | Everything bytesift knows about the file and what it costs (size, format, rows, workers, indexing time and speed, memory, the request count), the kept fields with Choose fields, and the scroll test and speed test. With several files, a list of them instead, each with its colour, format, rows, size and where its lines went, and what placing them cost |
| Search field | Where searches are typed. Enter searches, Escape clears, and the line below then offers Restore search until something else is typed or searched; `/` jumps here from anywhere. Field names, keywords, operators and values are each set in their own tone as they're typed. While a field name is being typed, a list offers the kept and found fields that fit: the arrows choose, Tab completes, Escape closes. A mistake is underlined under the exact word, with the reason below. The field shows the matches and the time; the line below says what it cost to find them |
| Timeline page | Lines or matches over time, with errors in their own lane, filling the page (§6.7). Hover, or use the arrow keys, to read a bar; drag, or press Enter, to search its time; Show the matching lines goes to Lines |
| Lines page | The log table: the scrolling rows: a level bar, the row number, a column for each kept field, then the record as written. After a search, only the matches, each with its row number in the file. Clicking a column's name counts its values |
| File column | With several files open, a column after the row number: each line's file, as its colour and its name, so the colour is never the only way to tell. Row numbers count within each file |
| Record inspector | Beside the rows: the selected record in full, with its real line breaks, and its kept fields. Clicking a field's name counts its values |
| Counts panel | In the inspector's place: a field's most common values among the matches on screen, each with its lines and a bar for its share, then the lines without it, the other values, and what the count cost. For numbers, the smallest, largest and average too. Click a value to add it to the search; Escape closes it (§6.8) |
| Field picker | Choose fields: every field found when the file opened, how often it appears and how it would be stored, or why it can't be. Keep up to eight. Count, beside any field, counts its values. With several files, every file's fields by name, kept in each file that has them (§5.5) |
| Scroll test | Started from the File page; switches to Lines and measures scrolling there (`benchmarks/README.md` §3) |
| File list | The files open together, each with its format, line count and colour, why one couldn't be placed by time, and whether it's remembered |
| Remember this file | On the File page, beside the file's details: saves its index and kept fields in this browser, or with Forget this file, deletes them (§5.4). Offered once the fields are read, and never for the sample |
| Storage panel | On the File page: every saved index and unpacked copy in this browser, with its size and date, each with Delete, and Delete all (§9) |
| Speed test panel | On the File page: times four searches on the files open and saves the results (§11) |
| Sample loader | Open a sample outage, on the welcome screen: makes the sample outage in the page and opens it, then shows the guide's three searches above its lines (§12) |

### 8.3 Reading records

Every row is one line tall, whatever the record holds, because rows of fixed
height are what let the view scroll through millions of records without
measuring any of them. A line break inside a CSV value shows as ↵.

Kept fields come first, as columns sized in characters of the log font:
times as `HH:MM:SS.mmm`, levels as a word, numbers right-aligned. A text
column is as wide as nine in ten of its values, measured once from the first
rows to arrive, between 6 and 28 characters; longer values are cut to fit. The record follows as written, so nothing is hidden or reformatted.

To read a record in full, click it and press Enter, or double-click it. The
inspector opens beside the rows, with the record as written, line breaks and
all, then its kept fields. The rows keep their full height. The arrow keys
(or j and k) then move from record to record, and Escape closes the
inspector.

The bar at the left of each row, and the level column, show the record's
level. Only trouble gets a colour: amber for warnings, red for errors and
rose for fatal; trace, debug and info stay quiet greys, so the rare lines
stand out from the common ones. Each level is also
written as a word, so colour is never the only difference. Both come from
the stored level field, so they appear once the fields have been read, and
not at all for files without a level.

### 8.4 Changing which fields are kept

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

### 8.5 Staying smooth

At 60 frames per second, each frame has about 16 milliseconds. Scrolling
updates only the few dozen rows on screen, and the timeline redraws only when
its data changes.

Columns made each row several times busier, so each row's cells are written
by one update per row, into text nodes it keeps, and only where something
changed. Each row is laid out on its own (CSS containment), so changing one
can't make the browser lay out the rest. And the scrollbar works out its
position from the view's height, kept from the last resize, rather than
reading the track's size, which made the browser lay out the page on every
scroll step.

Timed in the page, 400 one-line steps in Chromium with 27 rows on screen, a
step takes about 0.2 ms, against about 0.8 ms for the screen before columns
with 26 rows. On the two-core test machine the scroll test's own per-frame
figure swings by several times from run to run, because the page competes
with the two workers fetching rows for the same cores, so I use it to look
for missed frames, and the in-page timing to compare versions. Headless
WebKit, which paints text in software, missed 9 frames scrolling steadily,
against 105 before.

Motion is limited to what someone caused: a press, a panel arriving, and the
timeline's change when a search finishes. It uses only movement and fading,
never layout, and stops entirely under reduced motion. Floating panels are
translucent, blurring what's behind them, and turn solid when the system asks
for less transparency or more contrast.

---

## 9. Keeping your data private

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

**The page counts its own network activity.** The top bar stays quiet while
the page has made no data requests since it loaded, and no requests of any
kind to another site; otherwise a warning appears saying how many it has.
It should never appear, whatever file you open, and you can
confirm that in your browser's developer tools. This counter cannot see
requests made from inside the workers; those are covered by the policy above.

**Nothing from outside.** No analytics, no externally hosted scripts or fonts.
Everything the app needs is part of the build, and (M4) it will keep working
offline after the first visit.

The only things bytesift ever writes are in the browser's private storage:
unpacked copies of gzip files, and the saved indexes of files you chose to
remember (§5.4). The sample outage is made in memory and never written. The
File page's storage panel lists everything stored, with its size and date, and
deletes any of it, or all of it. An unpacked copy that an open file is read from
can only be deleted once the file is closed. Log content is never written to
the browser console or included in error messages.

---

## 10. Browser support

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
| Listing a folder of private storage | The storage panel | 86 | 111 | 15.2 |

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

`npm run check-browsers` drives the built site in Playwright's Chromium,
Firefox and WebKit and compares what each shows with the baseline (ADR-028,
§13.4). Those are current engines, not the minimum versions above.

I've left some things out on purpose: shared memory between workers (it needs
special server headers), Chrome's own file-picker API (other browsers don't
have it), and GPU computing. Phones are not supported in the first release,
because mobile browsers allow each tab far less memory.

---

## 11. Measuring speed honestly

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

Searches 2 to 5 can be timed by anyone, on their own files, from the File
page's search speed test (ADR-027). It runs each on every open file, fresh
each time, never reused or narrowed, shows the typical time and the slow end,
and saves a report with the browser and the files. It leaves the search on
screen as it was.

---

## 12. The sample outage

`bytesift-gen` creates realistic log files that come out identical, byte for
byte, every time you give it the same seed. I wrote it for two reasons: the
speed tests need repeatable files, and anyone trying bytesift should be able to
load a sample and solve a realistic incident in three searches. The same Rust
code runs on the command line and inside the web app.

To keep the output identical everywhere, it uses its own small random number
generator (SplitMix64) rather than a library that might change between
versions. It never reads the clock: every timestamp counts from a fixed start
time, 2026-11-28 at 08:00 UTC. And it never relies on anything whose order
could vary between runs. A test checks that the same seed always produces the
same bytes.

By default it produces six hours of ordinary background traffic. With
`--scenario outage` it tells a story. Over a six-hour window, five services (`api-gateway`,
`payments`, `ledger`, `auth` and `healthcheck`) handle normal daily traffic
with the usual scattering of errors. Three hours and eight minutes in, a new
version of `ledger` starts rolling out. Four minutes later, ledger's pool of
database connections runs out (`pool exhausted: 50/50 in use`), and its slowest
responses go from about 40 milliseconds to 3 seconds. A minute after that,
`payments` starts logging `upstream timeout after 3000ms (ledger)` and the
gateway starts returning 502 errors for payment requests. Half an hour later
the release is rolled back, and things recover over about five minutes.

The welcome screen offers "Open a sample outage". The page makes it with the
same Rust code, in the coordinator, as 64 MB of JSON lines from seed 42, held
in memory and never written to storage (ADR-027). A guide above its lines then
offers three searches, each run with a click, that walk you to the cause:

1. `status == 502` shows the spike on the timeline, from 11:13 to about 11:47.
2. `service == "payments" AND level == "ERROR"` shows the payment errors,
   nearly all timing out on ledger.
3. `ledger`'s release and errors between 11:07 and 11:14 show the deployment at
   11:08, then the exhausted connection pool. That's the cause.

The sample generator writes the same events as JSON lines, CSV or logfmt, at
any size; a gzipped file is one of them compressed with `gzip`.

---

## 13. Milestones

I've split the work into four milestones. Each ends with a check that has
to pass before I start the next one. The first milestone deals with the
biggest unknown, how fast browsers can actually read a local file, before anything
else depends on the answer.

| | Milestone | What it covers | Done when | Status |
| --- | --- | --- | --- | --- |
| M1 | Foundations | Project set-up, the coordinator and shards, the line index, gzip support, custom scrolling | File reading speed is measured in Chrome, Firefox and Safari | Done in Chrome and Edge (§13.1) |
| M2 | Indexing and viewing | Stored field values, block summaries, logfmt and CSV, safe CSV splitting, the field picker | A 2 GB file scrolls smoothly in all three browsers | Done in Chrome and Edge (§13.2) |
| M3 | Searching | Reading searches, answering from memory, the quick text check, result sets, the timeline | Searches give the same answers as the TypeScript baseline on every test file | Done (§13.3) |
| M4 | Polish and proof | Several files at once, counting by field, the sample outage, a speed test panel, saved indexes, a storage panel, tests in three browsers, gzip in all three | Measured results are published in the README, and merged files and counts agree with the baseline | Built and checked in three engines (§13.4); Firefox and Safari still to measure on real machines |

Firefox and Safari still have to be measured on real machines for M1 and M2;
the headless runs so far are in §13.2.

CSV and gzip support are both in the first release. Gzip comes first, in M1,
because it affects how files are read at the most basic level. CSV comes in
M2, alongside logfmt.

### 13.1 Milestone 1 results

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

### 13.2 Milestone 2 results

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

### 13.3 Milestone 3 results

M3 is done: on every test file, bytesift gives the same answer as the
TypeScript baseline to every search, row for row.

The baseline, in `web/src/baseline/`, is a plain TypeScript version of
searching. I wrote it from the rules in this document, §6.3 and the
grammar in Appendix A, rather than by translating the Rust,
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
  the same engine. I've checked in Chromium, Firefox and WebKit that searches
  give the command-line tool's counts; automated tests in all three come in
  M4.

---

### 13.4 Milestone 4 so far

Counting by field (§6.8) is built and passes its part of the gate: on the six
test files, 222 counts agree with the baseline, value for value, including
fields the baseline refuses and counts past the limit of distinct values. To
check the gate can fail, I stopped the engine reading whole numbers as
numbers when counting; it named 25 counts that differed. On a 60 MB sample of
349,484 lines, in headless Chrome on a two-core test machine, counting a kept
field among 3,482 matches took 7 ms from memory, and counting a field that
isn't kept, over every line, read all 349,484 records in 433 ms.

Several files open as one list in time order (§5.5), the first of two steps.
The gate merges five sets of files with bytesift and with the baseline and
compares the whole order, line by line: three formats over the same six
hours, two files on back-to-back days given later first, a file with untimed
and jittered lines, four files three of which must go after the others, and
three files whose lines tie. All five agree. To check the gate can fail, I
let a later file win ties; it named both sets with ties. On the back-to-back
pair the merger read the times of 8,192 of 67,454 lines, placing the rest by
block. In headless Chrome on the two-core test machine, three files of
704,762 lines in all (JSON lines, CSV and logfmt over the same hours) were
put in time order in 458 ms, and the order took 0.7 MB. Searching, the
timeline and counts across files are the second step.

In the second step search, the timeline, counts and the field picker span
several files (ADR-025). The gate now also runs 39 searches on each of the
five merge sets and compares every match, and its place in the merged order,
with the baseline; all agree. To check the gate can fail, I shifted the
core's pick of matches by one row; it named three sets. In the browser, on
the three files above, `status >= 500` gave the same 7,049 matches in the
same order as the command line, answered from memory in 16 ms.

The sample outage is made in the page (§12). In headless Chrome on the
two-core machine, it was written and opened in 1.2 s, and its three guided
searches showed the 502 spike and ledger's release followed by its exhausted
pool. The search speed test panel (§11) ran on two files of 564,080 lines in
all and left the search on screen as it was.

Saved indexes and the storage panel are built (§5.4, §9): reopening a
remembered 500 MB file took 0.4 s instead of 2.4 s.

The browser check (ADR-028) runs the built site in Playwright's Chromium,
Firefox and WebKit. In each engine it checks 43 answers against the baseline:
line counts, a field's counts, four searches' matches and first rows on JSON
lines, CSV, logfmt and gzipped logfmt files of 20 MB, the same searches on two
of them merged, the sample made in the page, and a remembered file reopened
after a reload; and that no request was made and no error logged. All 43
agree in all three engines, which took 21 to 29 s each on two cores. To check
it can fail, I made restored text columns give each value the next value's
code; it named the remembered file's search on `service`.

## 14. Risks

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

---

## 15. Yet to decide

These are choices I haven't made yet, and what each one depends on.

**How many shards a file should get.** Right now files under 32 MB get one
shard and everything else gets one per core. A smoother rule, scaling the
number of shards with file size, might open medium-sized files faster. M1
measured reading speed, not what each extra worker costs to start, so I'll
decide once I've timed opening medium-sized files with different numbers of
shards.

**Whether to handle free-form text logs better.** Plain `.log` files with no
structure can only be searched as text for now. A later version could let
people describe their own line format with a pattern, so fields can be pulled
out of any log. It's useful, but not needed for the first release.

**Which CSV files to accept beyond the standard.** Right now a CSV file must
use commas, double quotes and a header row. Files separated by tabs or
semicolons, and files with no header, are common in practice. Supporting them
means guessing the separator and whether the first row is a header, and both
guesses can be wrong in ways that are hard to notice: a wrong separator
gives every row the wrong columns. I'll decide once I've seen how often real
exports need it.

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

---

## 16. Rules to keep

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

---

## Appendix A. The search grammar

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
