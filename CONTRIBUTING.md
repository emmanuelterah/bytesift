# bytesift — Rules for every change

- **Applies to:** every file in the repository, and every change, mine or anyone else's.
- **Companion docs:** [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) (how the parts fit
  together, and why) and [`AGENTS.md`](AGENTS.md) (the short version, for coding agents).
- **Enforcement:** most rules are checked on every push; §10 says which, and how. The rest
  rely on care and on review.

If a rule ever gets in the way of doing the right thing, I'd rather talk about changing the
rule than quietly break it.

---

## 1. Look things up before writing code

Before writing code, I check how the problem is usually solved, what the
browser or library actually supports, and what it costs. A few minutes of
reading often saves hours of work and a lot of CPU and memory. Assumptions
that turn out to matter, like "Safari supports this" or "this call doesn't
copy", get confirmed first and then written down in a comment or in
`docs/ARCHITECTURE.md`.

---

## 2. Keep the core separate from the outside world

bytesift follows the hexagonal style of design, also called ports and adapters.
The idea is simple: the code that decides things never talks to the outside
world directly.

- **The core** (`crates/bytesift-core`) holds the logic: recognising formats,
  finding records, storing fields and running searches. It works on plain data it is
  handed. It never opens files, reads the clock, touches the network, or knows
  it is running in a browser.
- **Ports** are the interfaces the core uses when it needs something from
  outside, written as Rust traits that live in the core. When the core needs
  to read bytes, it asks for "something that can read bytes from a position",
  not for a browser `File` or a disk file.
- **Adapters** plug real things into those ports. The browser workers
  (`crates/bytesift-wasm`, `web/src/workers`) are adapters, and so is the
  command-line tool (`crates/bytesift-cli`). Adapters translate and pass data
  along. They don't make decisions.

The test for any new code is to ask which of the three it belongs to. If logic
creeps into an adapter, it moves into the core. If the core starts needing a
browser or the file system, it gets a port instead.

---

## 3. Follow the SOLID principles

These five principles keep code easy to change. Here's what each one means in
this project:

- **One job per piece.** A function, type or module does one thing. If its
  description needs the word "and", it is probably two things.
- **Extend, don't edit.** New behaviour is added alongside what exists. For
  example, a new file format is a new adapter for the format port, not another
  branch in a growing `match` spread across the code.
- **Keep promises.** Anything that implements a trait or interface must
  behave the way that interface promises, so callers never need to check which
  implementation they were given.
- **Small interfaces.** A trait or interface asks only for what its callers
  use. Two small traits are better than one large one that most users only
  half need.
- **Depend on what you need, not on how it's built.** The core depends on its
  own ports, never on adapters. Adapters depend on the core, never the other
  way round.

---

## 4. Stored data must survive anything (ACID)

bytesift has no database, but it does write to the browser's private storage:
unpacked gzip files today, and (M4) sample files and saved indexes. Every one
of those writes follows the four ACID guarantees databases make:

- **All or nothing.** A write either finishes completely or leaves nothing
  that looks finished. Data is written first and a "complete" marker last, so
  a half-written file is never mistaken for a whole one.
- **Always valid.** Anything read back is checked before it is trusted:
  expected size, format version, and which file it belongs to. If any check
  fails, the stored copy is thrown away and rebuilt.
- **No interference.** Two tabs or workers never write the same stored item
  at the same time. Writers take a named lock first, using the browser's Web
  Locks API, and every wait for a lock has a time limit, so a stuck lock can
  never freeze the app.
- **Lasting.** Data is flushed to storage before the "complete" marker is
  written.

The same thinking applies to state in memory. A change to shared state
happens completely or not at all, and is never left half-applied after an error.

---

## 5. Write code that is easy to read

- **Lines are at most 100 characters.** This applies to every source file.
- **Plain words.** Names and comments use ordinary language. Use the domain's
  own words where they're the clearest ("record", "shard", "checkpoint"), and
  avoid jargon where a plain word works.
- **Clear over clever.** If an optimisation makes code harder to follow, it
  comes with a short comment saying what it does and why it is worth it, plus
  a measurement that proves it.

---

## 6. Short, accurate docs, and nothing obvious

Every function, method, type, class and module has a doc comment (`///` in
Rust, `/** */` in TypeScript). It says what the name and signature don't:
what the code does, its effect (what it returns, changes, sends or writes),
and when it fails. A word the name already says is a word too many.

Accuracy comes before everything else. A description says only what the code
really does today, checked against the code itself, not what it was meant to
do or will do later. One line is often enough; three is a lot. For example:

```rust
/// Returns the nearest saved offset at or before shard-local `row` and how
/// many records to skip from there, or `None` past the last record.
pub fn locate(&self, row: u64) -> Option<(u64, u32)>
```

Fields, enum variants and constants get a comment only when their name and
type can't carry the meaning: units, an unusual range, why a value was chosen.
`records: u64` needs none; `quotes: u64`, counted only for CSV, does.

Inline comments explain why, never what. If a comment restates the line below
it, delete it.

---

## 7. Handle every error, and say what went wrong

- **No crashing on bad input.** Library and app code never uses `unwrap`,
  `expect`, `panic!` or `todo!`. Errors are returned and passed up with `?`.
  Tests may use `unwrap`, because a failing test should stop loudly.
- **Errors are specific.** Each error says what failed and, where it helps,
  what to do about it: "Not enough browser storage to unpack logs.gz: 120 MB
  free, at least 900 MB needed", not "Error".
- **Nothing is silently swallowed.** A `catch` that ignores an error is only
  allowed where ignoring it is truly correct, and it carries a comment saying
  why.
- **Errors never leak log content.** Messages describe the problem, not the
  data. A line from someone's log file never ends up in an error message or
  the console.
- **Clean up on failure.** When something fails halfway, it undoes what it
  started: partial files are removed and workers are stopped (§4).
- **The user always finds out.** Every failure ends in a clear message on
  screen, never a page that silently stops responding.

---

## 8. Fast and lean by design

bytesift exists to handle files bigger than memory, so performance is part of
correctness, not an extra.

- **Batch, never one at a time.** Crossing a boundary is expensive, whether
  it's between the page and a worker, between JavaScript and WebAssembly, or a
  read from disk. Anything that would cross a boundary once per item does it
  once per batch instead. Fetching 200 rows means one request, one read and one
  engine call, not 200. This is the "N+1" problem, and it's never acceptable.
- **No races.** Any time two things can happen at once (two files opened
  quickly one after another, a reply arriving after you've scrolled on, two
  tabs using the same stored file), the code decides explicitly which one wins.
  Late replies to outdated requests are ignored, and newer work cancels older
  work.
- **Don't copy what you can borrow.** Large data is passed by reference or
  handed over between workers instead of being copied. Memory is sized up
  front where the size can be known.
- **Memory stays bounded.** Nothing grows with file size unless it has to,
  and what does grow (the index, stored fields) has a known cost per record,
  written down in `docs/ARCHITECTURE.md`.
- **Measure, don't guess.** A performance claim needs a measurement, taken
  the way `benchmarks/README.md` describes.

---

## 9. Security first

People open production logs in bytesift. Those files contain customer data,
so every change is judged by what it could leak or break.

- **Logs never leave the machine.** No code sends log data anywhere. The
  Content Security Policy in `web/vite.config.ts` only gets stricter, never
  looser, and the network-request counter must still read 0 after opening any
  file.
- **Treat every input as hostile.** Log files can be enormous, malformed,
  deliberately crafted, or not text at all. Code must cope with very long
  lines, broken UTF-8, files that unpack to huge sizes, and empty files,
  without crashing, hanging or running out of memory.
- **Display data as text, never as code.** Log content is only ever shown as
  plain text. It is never inserted as HTML or run as code: no `innerHTML`, no
  `eval`, no `new Function`.
- **No unsafe Rust.** `unsafe` is not allowed in this project.
- **Few, well-known dependencies.** Each new dependency is a security and
  maintenance cost, so it needs a reason. Dependencies are checked for known
  vulnerabilities on every change.
- **No secrets in the repo.** Keys, tokens and credentials never get
  committed. `.gitignore` guards against the common cases, but care comes first.

---

## 10. What is checked, and how

Every push runs the automatic checks in `.github/workflows/ci.yml`, and a change can't be
merged until they pass. One check is too slow for every push and is run by hand.

| Rule | How it's checked | When |
| --- | --- | --- |
| Lines of at most 100 characters | `rustfmt` for Rust, plus `scripts/check-line-length.sh` for every source file | Every push |
| Consistent formatting | `cargo fmt --all --check` | Every push |
| Every public Rust item has a doc comment | `missing_docs`, denied for the whole workspace | Every push |
| No `unwrap`, `expect`, `panic!`, `todo!`, `unimplemented!` or `dbg!` outside tests | Clippy lints, denied | Every push |
| No `unsafe` Rust | `unsafe_code`, forbidden for the whole workspace | Every push |
| No other lint warnings, native or in the browser build | `cargo clippy -- -D warnings`, for both targets | Every push |
| Tests pass | `cargo test --workspace` | Every push |
| TypeScript is type-correct, and the site builds | `tsc` in strict mode, as part of `npm run build` | Every push |
| No known vulnerable dependencies | `cargo audit`, and `npm audit` at high severity | Every push |
| Searches give the same rows as the TypeScript baseline | `npm run check-baseline` in `web/` | By hand, for any change to what a search matches |
| The built site gives the baseline's answers in Chromium, Firefox and WebKit | `npm run check-browsers` in `web/`, after `npm run build` | By hand, for any change to the web app's workers, storage or what it shows |

The rest (the architecture, accurate descriptions, plain language, no races,
batching) are checked by reading the change carefully before it's merged.
When in doubt, `docs/ARCHITECTURE.md` explains how the parts fit together.
