# bytesift

**Open and search multi-gigabyte log files in your browser, without uploading a byte.**

Drop in a log file of JSON lines, logfmt or CSV, gzipped or not, and you can scroll through it
about a second later, however large it is. Searches like `status >= 500 AND latency_ms > 1200`
come back in milliseconds, and free-text searches run at the speed the disk can be read, on
every CPU core. The file stays on your disk the whole time, and the page is locked so it can't
send anything anywhere. I built bytesift to prove those claims with measurements, and its
answers with an independent second implementation.

**Rust → WebAssembly · SolidJS · strict TypeScript · hexagonal core · MIT · M1–M3 done, M4 built**

**[Try it in your browser](https://emmanuelterah.github.io/bytesift/)** · nothing to install,
nothing uploaded · [how it compares](docs/COMPARISON.md) · [changes](CHANGELOG.md)

![Solving the sample outage in three searches: the 502 spike on the timeline, payments failing
on ledger, then ledger's release and its exhausted connection pool](docs/media/sample-outage.gif)

No log at hand? Choose **Open a sample outage** on the welcome screen. The page writes a 64 MB
incident itself and offers three searches that walk from the symptom to the cause.

---

## The results

The speed figures come from an 8-core Windows machine with 32 GB of memory, in Chrome and
Edge, unless the row says otherwise. The saved reports are in
[`benchmarks/results/`](benchmarks/results/), and [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
has the full write-up of each milestone.

| What was tested | Result |
|---|---|
| Reading a 1 GB file, 8 workers, against a native tool at 2,223 MB/s | Chrome **2,175 MB/s** (98% of native), Edge **1,967 MB/s** |
| Opening a 2 GB file of 11.9 million records | Scrolling after **1.1 s** in Chrome, **1.0 s** in Edge |
| Scrolling that file, steady and in fast flings | **0** missed frames at 60 Hz; bytesift's own work **0.5 ms** a frame |
| Jumping anywhere in that file | Screen filled in the **very next frame** (17 ms) |
| Memory for seven kept fields | **16 bytes** a record, about **110 MB** per GB of typical logs |
| `status >= 500 AND latency_ms > 1200` on 2.9 M records, one core | **7 ms**, answered from memory, 278 of 711 blocks skipped |
| A five-minute time range on the same file | **0.2 ms** |
| `"connection reset"` across 500 MB of raw text, two cores | **0.11 s**, every record checked |
| The same searches in Chromium, Firefox and WebKit, 700,000 records | From memory in **0.01 s**, text in **0.2–0.3 s**, alike in all three |
| 1,071 searches on 6 files, against a separate TypeScript version | **0** differences in **32.4 M** rows compared |
| One rule broken in the engine on purpose (`!=`) | Caught by the comparison, both searches named |
| Reopening a remembered 500 MB file, two cores (headless Chrome) | **0.4 s** instead of 2.4 s, the same answers |
| The built site in Chromium, Firefox and WebKit: counts, searches, merged files, gzip, the sample, a reopened file | **0** of 43 answers differ from the TypeScript version, in each engine |

## How it compares

| | bytesift | lnav | klogg | Other browser viewers |
|---|---|---|---|---|
| Runs in | A browser tab, nothing to install | A terminal | A desktop app | A browser tab |
| Searches on fields | A search language, answered from memory | SQL | Regular expressions on text | Mostly text |
| Timeline and counts | Yes | With SQL | Not described | Some |
| Several files merged by time | Up to 16 | Yes | Not described | Not described |
| Follows a growing file | No | Yes | Yes | Not described |
| Answers checked against a second implementation | Yes | Not published | Not published | Not published |

bytesift is built for the moment you're holding a large structured log you can't upload. For a
live file, logs on a server, or your own line formats, lnav or klogg may suit you better.
[The full comparison](docs/COMPARISON.md) covers seven tools, and where each one wins; "not
described" means it isn't in that tool's own feature list.

## The idea in one picture

```mermaid
flowchart TB
    F[("Your log file<br/>read in place, never loaded whole")]
    P["The page (SolidJS)<br/>search field, timeline, log table"]
    C["Coordinator worker<br/>detects the format, splits the file, combines answers"]
    S1["Shard 1<br/>Rust engine in WebAssembly"]
    S2["Shard 2"]
    SN["Shard N<br/>one per core, up to 8"]
    P <-->|"searches and rows on screen"| C
    C --> S1 & S2 & SN
    F -.->|"each shard streams its own slice"| S1 & S2 & SN
```

Each shard reads its own slice of the file once, keeps a map of where its records start, and
stores up to eight of the most useful fields in a compact form: about 16 bytes a record. After
that, the file itself is only read for what's on screen and for searches that memory can't
settle. Everything above the file runs inside one browser tab, and a security policy written
into the page stops it from talking to any other address.

## Why build this

When a production system misbehaves, the evidence is usually in a few gigabytes of logs pulled
off a server mid-incident. Text editors give up on files that size, and uploading them to a
hosted log service is slow, costs money and is often not allowed, because logs are full of
customer data, IP addresses and payment references. bytesift is a study of how far a plain
browser tab can go instead: no server, no install, no account. There's no database or search
library underneath. The record index, the field store, the search language, the planner and the
checks are all written by hand, so every claim above can be traced to the code that makes it.

## Quickstart

You need Rust (via rustup, with the `wasm32-unknown-unknown` target), Node 22 or later, and
wasm-pack (`cargo install wasm-pack`).

```sh
cargo test --workspace                                   # the engine's tests
cargo run --release -p bytesift-gen -- --size-mb 500 --seed 42 --out sample.jsonl

cd web
npm install
npm run wasm                                             # build the engine for the browser
npm run dev                                              # open http://localhost:5173
```

Open `sample.jsonl` in the page, then try `level == "ERROR"`, drag across the timeline to
search a stretch of time, or type `"connection reset"`. The same seed always makes the same
file. Or choose "Open a sample outage" on the welcome screen: the page makes a 64 MB incident
itself and offers three searches that find its cause.

<details>
<summary><b>Make other sample files</b></summary>

```sh
cargo run --release -p bytesift-gen -- --size-mb 500 --seed 42 --format csv --out sample.csv
cargo run --release -p bytesift-gen -- --size-mb 500 --seed 42 --format logfmt --out sample.logfmt
gzip -k sample.jsonl                                     # bytesift opens .gz files too
```

The CSV file has values that span several lines, and the logfmt file has escaped quotes and
bare flags, so both exercise the awkward cases.

</details>

<details>
<summary><b>Use the same engine from the command line</b></summary>

```sh
cargo run --release -p bytesift-cli -- index sample.jsonl       # index it, as the browser does
cargo run --release -p bytesift-cli -- fields sample.jsonl 0    # how one record's fields read
cargo run --release -p bytesift-cli -- columns sample.jsonl     # which fields are kept, and cost
cargo run --release -p bytesift-cli -- check 'status >= 500 AND latency_ms > 2s'
cargo run --release -p bytesift-cli -- search sample.jsonl 'status >= 500' --check-all
```

`check` prints a search's standard form or points at the mistake. `--check-all` also checks every
record against the answer, so you can test bytesift on your own files.

</details>

<details>
<summary><b>Check the answers against the TypeScript version</b></summary>

```sh
cargo build --release -p bytesift-cli -p bytesift-gen
cd web && npm run check-baseline                         # all six files, a few minutes
npm run check-baseline -- awkward                        # only the files with "awkward" in the name
```

It makes three generated files and three deliberately awkward ones, runs every search through
both versions, and prints the first differing rows if any search disagrees.

</details>

<details>
<summary><b>Check the built site in Chromium, Firefox and WebKit</b></summary>

```sh
cd web
npx playwright-core install chromium firefox webkit      # once
npm run build
npm run check-browsers                                   # all three engines, about 30 s each
npm run check-browsers -- firefox                        # one engine
```

It opens test files in each engine as a person would, and compares line counts, counts,
searches, merged files, the sample outage and a remembered file with the TypeScript version.

</details>

<details>
<summary><b>Build the finished site and measure your own browser</b></summary>

```sh
cd web
npm run build                                            # the finished site, in web/dist/
npm run preview                                          # serve it, with the security policy
```

Use the preview to check the security policy; the development server doesn't apply it. The built
site is plain files that work from any folder of any static host; every push to `main` publishes
it on GitHub Pages through `.github/workflows/deploy.yml`. The
speed test page, linked from the app's header, measures how fast your browser reads a local
file. [`benchmarks/README.md`](benchmarks/README.md) explains how to run it and save results.

</details>

## How it works

1. **Read the file in place, on every core.** The file is split into one slice per core, and
   each slice is streamed by its own worker. Nothing is copied into the page; only the lines on
   screen are ever sent to it.
2. **Cut slices on whole records.** A slice boundary can't fall inside a record, even in CSV,
   where a quoted value may hold line breaks. Each shard checks its first cut and redoes its
   work if the guess was wrong, so the result is right either way
   ([details](docs/ARCHITECTURE.md#42-splitting-a-csv-file-safely)).
3. **Keep a little, compactly.** Up to eight fields, picked automatically and changeable in the
   field picker, are stored at about 16 bytes a record, with a summary per block of 4,096
   records: its time range, its levels and the range of each number
   ([details](docs/ARCHITECTURE.md#5-what-is-kept-in-memory)).
4. **Answer from memory first.** A search is planned against the kept fields. Each block is
   judged from its summary as no, yes or mixed, and only mixed blocks look at their rows. Most
   searches on kept fields finish without reading the file at all
   ([details](docs/ARCHITECTURE.md#65-answering-from-memory)).
5. **Read only what's left.** What memory can't settle is checked in the raw text, but only in
   the stretches that still have records to check, with a quick byte-level test first. Regular
   expressions use an engine that runs in linear time, so no pattern can hang a tab
   ([details](docs/ARCHITECTURE.md#66-searching-the-raw-text)).
6. **Narrow, don't restart.** A search that narrows the previous one, such as adding a time range
   by dragging across the timeline, only rechecks the earlier matches.
7. **Draw only what's visible.** Browsers can't draw an element tall enough for tens of millions
   of lines, so the log view does its own scrolling and asks for one screen of rows at a time.
8. **Lock the page.** The security policy lets the page load only its own files and send data
   nowhere, and the top bar counts requests so anyone can check
   ([details](docs/ARCHITECTURE.md#9-keeping-your-data-private)).

## Searching

```text
status >= 500 AND latency_ms > 1200
path =~ "^/api/v2/payments" message CONTAINS "timeout"
(level == "ERROR" OR level == "FATAL") AND NOT service IN ("healthcheck", "probe")
"connection reset" @ts >= "2026-11-28T14:30:00Z"
```

| You write | It means |
|---|---|
| `a b` or `a AND b`, `OR`, `NOT`, brackets | Both, either, not, grouped |
| `==  !=  <  <=  >  >=` | Compare a field; numbers as numbers, times as times |
| `CONTAINS`, `ICONTAINS` | Text inside a field, with or without caring about case |
| `=~ "pattern"` | A regular expression; start it with `(?i)` to ignore case |
| `IN (...)`, `EXISTS` | One of several values; the field is present |
| `2s`, `150ms` | Durations, compared in milliseconds |
| `@ts` | The timestamp field, whatever the file calls it |
| `http.status`, `` `user name` `` | A nested value; a name with spaces |
| `"plain words"` | Text anywhere in the record |

A mistake is underlined under the exact word, with the reason below it. The full rules, including
every edge case, are in [Searching](docs/ARCHITECTURE.md#6-searching) and the grammar in the
[appendix](docs/ARCHITECTURE.md#appendix-a-the-search-grammar).

## Milestones

| | Milestone | What it proves | Status |
|---|---|---|---|
| M1 | Foundations | A browser can read a local file at close to native speed, on every core | Done |
| M2 | Indexing and viewing | A 2 GB file scrolls with no missed frames, in a fixed memory budget | Done |
| M3 | Searching | Searches give the same rows as a separate implementation, on every test file | Done |
| M4 | Polish and proof | Several files merged by time, counts by field, gzip and all three browsers tested | Built and checked in three engines; Firefox and Safari to measure on real machines |

Chromium and Firefox also pass the scrolling test in headless runs. WebKit's headless build
misses it on painting, with bytesift's own work still under 1 ms a frame, so Firefox and Safari
are still to be measured on real machines.

## What it doesn't do yet

bytesift is a study of one hard problem, searching a huge local file fast and privately, not a
replacement for a hosted log platform. Here's where it stands, plainly:

| Area | Today | Planned |
|---|---|---|
| Files | Several at once, up to 16, merged by time, searched and counted as one | More than 16, or files placed by a field other than their time, aren't planned |
| Analysis | Finding lines, counting them over time, and counting a field's values among them | Counting written into the search is [yet to decide](docs/ARCHITECTURE.md#15-yet-to-decide) |
| Live logs | A file as it is when opened | Following a file as it grows isn't planned |
| Formats | JSON lines, logfmt and CSV with commas and a header | Tabs, semicolons and headerless CSV are [yet to decide](docs/ARCHITECTURE.md#15-yet-to-decide) |
| Free-form text | Plain text search only | Describing your own line format, later |
| Reopening | A file you choose to remember reopens from its saved index in this browser | Nothing is saved unless asked; old saves aren't cleared on their own |
| Browsers | Measured in Chrome and Edge; answers checked in Chromium, Firefox and WebKit | Firefox and Safari speed on real machines |

## Project layout

```text
crates/
  bytesift-core/   the engine: formats, records, fields, the search language, planning,
                   answers from memory, raw-text checks, counts over time (no I/O at all)
  bytesift-wasm/   the thin layer that exposes the engine to the browser's workers
  bytesift-cli/    the same engine on the command line: index, fields, columns, search, rows
  bytesift-gen/    a seeded generator of realistic JSON lines, CSV and logfmt logs
web/
  src/workers/     the coordinator and the shards
  src/ui/          the top bar, search field, and the Lines, Timeline and File pages
  src/baseline/    the plain TypeScript version that checks the engine's answers
  scripts/         the engine build, the answer check, and the check in three browsers
benchmarks/        the speed tests and their saved results
docs/              the full design, with every measurement
docs/adr/          twenty-eight decision records, one per significant choice
scripts/           checks that run on every push, like the line-length check
```

The core never opens files, reads the clock or knows it's in a browser. It works on the bytes
it's handed, and everything that touches the outside world sits in the thin layers around it.

## Engineering rules

- **Hexagonal core.** The engine depends on nothing outside itself; the browser, the command line
  and the tests are adapters around it.
- **Correct before fast, then measured.** Every search is checked against the plain TypeScript
  version, and every speed claim comes from a saved report, with the machine it ran on.
- **Bounded by design.** Searches, patterns, records and stretches all have limits, so a crafted
  file or a pasted search can't use unbounded time or memory.
- **Security first.** No inline styles or scripts, no outside resources, no log data in the console
  or in error messages.
- **Strict checks on every push.** `rustfmt`, `cargo clippy` with warnings as errors (for the
  browser target too), TypeScript in strict mode, every public item documented, lines of at most
  100 characters, and 117 engine tests. The full rules are in [`CONTRIBUTING.md`](CONTRIBUTING.md).

## Read more

| Document | What's in it |
|---|---|
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | The whole design: every decision, its reasons, the measurements and the risks |
| [`docs/adr/`](docs/adr/README.md) | Twenty-eight short decision records: each choice, its context and what it costs |
| [`benchmarks/README.md`](benchmarks/README.md) | How the speed tests work, and how to run them in your own browser |
| [`docs/COMPARISON.md`](docs/COMPARISON.md) | bytesift beside lnav, klogg, Toolong, LogViewPlus and other browser tools |
| [`CHANGELOG.md`](CHANGELOG.md) | What each release added |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | The rules every change follows, and which of them are checked automatically |
| [`SECURITY.md`](SECURITY.md) | How to report a weakness privately, and what counts as one |
| [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) | How everyone taking part is expected to behave |
| [`AGENTS.md`](AGENTS.md) | A short guide for coding assistants working on the repository |

## Browsers

bytesift works in desktop Chrome and Edge 108 or later, Firefox 114 or later, and Safari 16.4 or
later, and uses only features all four support. It needs no special server set-up and runs from
any static web host.

## Taking part

Bug reports, ideas and pull requests are welcome. Questions and ideas to talk through go in
[Discussions](https://github.com/emmanuelterah/bytesift/discussions), and bugs in
[Issues](https://github.com/emmanuelterah/bytesift/issues), without real log data, please. Issues
labelled **good first issue** are a good place to start, and [`CONTRIBUTING.md`](CONTRIBUTING.md)
has the rules every change follows. To report a security weakness, see [`SECURITY.md`](SECURITY.md).

## License

MIT. You're free to use, change and share bytesift, including in commercial work, as long as the
copyright notice stays with it. The full text is in [`LICENSE`](LICENSE).

Log text is set in IBM Plex Mono, bundled with the app under the SIL Open Font License; its
licence is in [`web/src/fonts/OFL-IBM-Plex-Mono.txt`](web/src/fonts/OFL-IBM-Plex-Mono.txt).
