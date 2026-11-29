# bytesift

I'm building bytesift so you can open and search very large log files in
your browser, without uploading them anywhere. Drop in a multi-gigabyte file of JSON lines,
logfmt or CSV, gzipped or not, and you can start scrolling through it in
seconds. The file stays on your disk the whole time; the browser only reads the
parts it needs, when it needs them.

> **Where things stand:** the first three milestones are done. Files open, get
> indexed using every CPU core, and scroll smoothly however large they are. In
> Chrome, reading a file reaches about 98% of native speed. JSON lines, logfmt
> and CSV, including values that span several lines, are all read, and the
> most useful fields are kept in memory in 16 bytes per record. A 2 GB file
> can be scrolled after about a second. Searches are answered from memory in
> milliseconds, the rest found in the raw text at gigabytes a second, regular
> expressions included. The search bar points out mistakes word by word, and
> a histogram shows matches over time. On every test file, bytesift gives the
> same answers as an independent, plain TypeScript version, search for search
> and row for row. Next: opening several files at once in time order,
> counting a field's values among the matches, a sample outage to
> investigate, an in-browser speed test, and published results. I've written
> up the full design in `docs/ARCHITECTURE.md`.

## How it works, briefly

When you open a file, bytesift splits it into one slice per CPU core and hands
each slice to its own background worker. Each worker runs the same engine,
written in Rust and compiled to WebAssembly, and builds a small index of where
its lines start. For an 8-million-line file, that index is about 1 MB.
Besides the index, only up to eight of the most useful fields are kept in
memory, compactly, so searches on them are answered without reading the
file. When you scroll, bytesift reads just the lines on screen from disk.

```text
The page (what you see)
   │
Coordinator (holds the file, splits it, combines answers)
   │
Workers × one per core (each indexes and reads its own slice)
   │
Your log file, read in place
```

Two details make this work at any size. The log view does its own scrolling,
because browsers can't draw an element tall enough for tens of millions of
lines. And the workers share nothing, so bytesift needs no special server
set-up and runs from any static web host.

## Your data stays yours

Every build includes a security policy that tells the browser to block the
page from sending data anywhere. The stats bar also counts the page's network
requests after it has loaded. Open any file and it should still say 0, which
you can confirm in your browser's developer tools.

## What's in this repository

| Folder | What it holds |
| --- | --- |
| `crates/bytesift-core` | The engine: recognising file formats, finding lines, and searching |
| `crates/bytesift-wasm` | The small layer that connects the engine to the browser |
| `crates/bytesift-cli` | The same engine as a command-line tool |
| `crates/bytesift-gen` | A generator for realistic sample log files |
| `web/` | The web app and its background workers |
| `scripts/` | Checks that run on every push, like the line-length check |
| `benchmarks/` | Speed tests and their results |
| `docs/` | How bytesift works, in detail |

## Running it yourself

You'll need Rust (installed with rustup, plus the `wasm32-unknown-unknown`
target), Node 22 or later, and wasm-pack (`cargo install wasm-pack`).

```sh
# Run the engine's tests and checks
cargo test --workspace
cargo clippy --workspace --all-targets

# Make a 500 MB sample log file. The same seed always gives the same file.
cargo run --release -p bytesift-gen -- --size-mb 500 --seed 42 --out sample.jsonl
# The same events as CSV, with some values spanning several lines:
cargo run --release -p bytesift-gen -- --size-mb 500 --seed 42 --format csv --out sample.csv
cargo run --release -p bytesift-gen -- --size-mb 500 --seed 42 --format logfmt --out sample.logfmt

# Index it from the command line, to compare with the browser later
cargo run --release -p bytesift-cli -- index sample.jsonl
# See how bytesift reads one record's fields (here the first)
cargo run --release -p bytesift-cli -- fields sample.jsonl 0
# See which fields it keeps in memory, and what that costs
cargo run --release -p bytesift-cli -- columns sample.jsonl
# Check a search: prints its standard form, or points at the mistake
cargo run --release -p bytesift-cli -- check 'status >= 500 AND latency_ms > 2s'
# Run a search; --check-all also checks every record against the answer
cargo run --release -p bytesift-cli -- search sample.jsonl 'status >= 500 AND latency_ms > 1200'

# Start the web app
cd web
npm install
npm run wasm      # builds the engine for the browser
npm run dev       # starts a local server on port 5173
```

`npm run build` produces the finished site in `web/dist/`, and
`npm run preview` serves it locally. Use the preview to check the security
policy, because the development server doesn't apply it.

`npm run check-baseline`, also run in `web/`, checks that bytesift gives the
same answers as the plain TypeScript version on generated and awkward files.
It takes two or three minutes.

The app also has a speed test page (linked from its header) that measures how
fast your browser reads a local file. `benchmarks/README.md` explains how to
run it and where to save the results.

## Browsers

bytesift works in desktop Chrome and Edge 108 or later, Firefox 114 or later,
and Safari 16.4 or later, and only uses features all four support.

## What's next

1. **Foundations** (done). Project set-up, the workers, the line index, gzip
   support, custom scrolling, and a speed test measured in Chrome and Edge.
   Firefox and Safari are still to be measured on real machines.
2. **Indexing and viewing** (done). CSV records and safe splitting, reading
   fields and timestamps, keeping the most useful fields in memory, level
   colours, the field picker, reading records in full, and a 2 GB file
   measured scrolling smoothly in Chrome and Edge. Firefox and Safari are
   still to be measured on real machines.
3. **Searching** (done). Reading searches, answering them from memory, quick
   text search with regular expressions, the search bar with result sets, and
   the histogram. bytesift gives the same answers as a plain TypeScript
   version on every test file.
4. **Polish and proof.** Opening several files at once, merged by time;
   counting a field's values among a search's matches; a sample outage to
   investigate, an in-browser speed test, saved indexes, and automated tests
   in all three browser engines, gzipped files included.

## Contributing

Every change follows the rules in `CONTRIBUTING.md`: how the code is
organised, how errors are handled, how fast and safe it has to be, and which
of those rules are checked automatically.

## License

bytesift is open source under the MIT License. You're free to use, change and
share it, including in commercial work, as long as the copyright notice stays
with it. The full text is in `LICENSE`.
