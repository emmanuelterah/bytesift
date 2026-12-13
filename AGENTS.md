# bytesift — Guide for coding agents

- **For:** coding agents (Codex, Cursor, Copilot, Claude Code and others) and the people
  directing them.
- **Binding rules:** [`CONTRIBUTING.md`](CONTRIBUTING.md). This file doesn't replace them; it
  says where things are, how to check your work, and what must never break.
- **Design:** [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), by section number.

This is the one agent guide for the project, read directly by most coding
tools. Claude Code reads it on its own when no `CLAUDE.md` exists. If you keep
a personal `CLAUDE.md` (git ignores it), add the line `@AGENTS.md` to it so
Claude Code follows this guide too.

bytesift is a browser-based log analyzer. A Rust engine, compiled to
WebAssembly, indexes and searches multi-gigabyte log files in parallel
workers. The file never leaves the user's machine.

---

## 1. Read before changing anything

1. `CONTRIBUTING.md`: the rules every change must follow.
2. The section of `docs/ARCHITECTURE.md` that covers what you're changing.
3. The code you're about to change, and the tests next to it.

Before relying on a browser feature, a library function or a performance
assumption, look it up and confirm it. Every browser bytesift targets must
support a feature before it's used: current Chrome, Edge, Firefox and Safari,
inside workers where that matters. If something can't be confirmed, say so
rather than guess.

---

## 2. Where code goes

bytesift uses a ports-and-adapters design. Decide which layer a change
belongs to before writing it.

| Layer | Path | What belongs there |
| --- | --- | --- |
| Core | `crates/bytesift-core` | All decisions: formats, record boundaries, indexing, searching. Works only on data it's handed. No files, clock, network or browser APIs |
| Browser adapter | `crates/bytesift-wasm` | Type conversion between JavaScript and the core. No logic |
| CLI adapter | `crates/bytesift-cli` | File reading and printing around the core. No logic |
| Workers | `web/src/workers` | Reading bytes, starting shards, routing messages |
| Messages | `web/src/protocol/messages.ts` | Every message type between page, coordinator and shards |
| Page | `web/src/engine.ts`, `web/src/ui`, `web/src/App.tsx` | Display and input only. Never touches log bytes |
| Sample data | `crates/bytesift-gen` | Deterministic log generator |
| Speed test | `web/src/bench`, `web/src/workers/readBench.ts` | File-reading speed test page (`bench.html`) |
| Baseline | `web/src/baseline`, `web/scripts/check-baseline.ts` | The plain TypeScript version of searching, and the gate that compares it with the engine. Written from the rules in the docs, never translated from the Rust |

If logic starts to appear in an adapter, move it into the core. If the core
starts to need something from outside, add a trait (a port) in the core and
implement it in an adapter.

---

## 3. Commands

Run from the repository root unless noted.

```bash
# Rust: format, lint (native and browser target), test
cargo fmt --all
cargo clippy --workspace --all-targets -- -D warnings
cargo clippy -p bytesift-wasm --target wasm32-unknown-unknown -- -D warnings
cargo test --workspace

# Every source line at most 100 characters
./scripts/check-line-length.sh

# Web app (from web/)
npm run wasm        # rebuild the engine after any change to a Rust crate
npm run typecheck
npm run build       # production build, with the security policy applied
npm run preview     # serve that build locally
npm run check-baseline   # bytesift's answers against the TypeScript baseline
npm run check-browsers   # the built site in three browser engines, against the baseline

# Sample data
cargo run --release -p bytesift-gen -- --size-mb 100 --seed 42 --out sample.jsonl
```

---

## 4. Done means all of this passes

- `cargo fmt --all --check`, both `cargo clippy` commands and `cargo test`
- `./scripts/check-line-length.sh`
- `npm run typecheck` and `npm run build`
- For anything that changes what a search matches: `npm run check-baseline`,
  with the rules in `docs/ARCHITECTURE.md` and the baseline changed to match
- For anything that touches the web app: open a generated sample in
  `npm run preview` (not `npm run dev`, which doesn't apply the security
  policy). Lines must load at the top, the middle and the end. The browser
  console must have no errors. The top bar must show no request warning.
  For changes to the workers or browser storage, also `npm run check-browsers`.

Report what you actually ran and what it showed. If a check couldn't be run,
say so; don't describe it as passing.

---

## 5. Rules that are easy to miss

These are all in `CONTRIBUTING.md`. They're repeated here because agents tend
to get them wrong.

- **No `unwrap`, `expect`, `panic!`, `todo!` or `unsafe` outside tests.** Return
  errors with `?`. Never silence a lint with `#[allow]` to get past this.
- **Every function and type gets a doc comment, and nothing says the obvious.**
  A doc says only what the name and signature don't: the effect, and when it
  fails. Fields and constants get one only when the name can't carry the
  meaning. Inline comments say why, never what. Describe only what the code
  really does today.
- **Error messages say what failed and what to do,** and never include text
  from the user's log file.
- **Batch every boundary crossing.** One message, one disk read and one engine
  call per page of lines, never one per line.
- **Settle every race explicitly.** Replies to old requests are ignored, using
  the session in the coordinator and the generation number in the page. Newer
  work cancels older work.
- **Saved data in the browser's storage** is written under a named lock (with
  a time limit) and flushed before its "complete" marker is written. It is
  reused only if the marker checks out.
- **Log text is shown as text only.** Never use `innerHTML`, `eval` or
  `new Function`.
- **The security policy in `web/vite.config.ts` may only get stricter.**
- **No new dependency without a stated reason.** Each one is a security and
  maintenance cost.

---

## 6. Things specific to this codebase

- **Record rule.** `RecordIndexer` and `find_records` in
  `crates/bytesift-core/src/index.rs` must agree on what a record is (non-blank,
  trailing `\r` dropped, and for CSV, line breaks inside quotes don't count).
  Change one and you must change the other. The two tests named
  `locate_then_find_records_round_trips_every_row` guard this.
- **CSV shard starts are guesses until checked.** Every CSV shard must start
  outside quotes. The coordinator checks this from the shards' quote counts and
  re-indexes the slices it corrects (`repairCsvSlices`). Don't skip the check
  for speed; it is what makes the result exact.
- **Generated engine bindings.** `web/src/wasm/pkg` is built output and is not
  committed. After changing anything a Rust crate exposes to JavaScript, run
  `npm run wasm` before type-checking the web app.
- **Two TypeScript settings.** Code in `web/src/workers` is checked with worker
  types and can't use page-only APIs. The rest of `web/src` uses page types.
  Shared types live in `web/src/protocol`.
- **No constant inline styles.** Solid turns constant `style={{…}}` values into
  a `style` attribute, which the production security policy blocks. Put fixed
  sizes in CSS classes; only values that change may use `style`.
- **Byte offsets cross into JavaScript as `f64`.** That's exact up to 2^53, so
  keep it that way rather than switching to `u32`.
- **The generator's output is pinned by a test.** If you change it on purpose,
  update `PINNED_FINGERPRINT` in `crates/bytesift-gen/src/lib.rs` and say why
  in the commit message.
- **`.cargo/config.toml` turns on WebAssembly SIMD.** Don't remove it: the fast
  search paths depend on it.

---

## 7. Writing docs and commits

- Docs are written in first person, in plain language, with technical terms
  explained the first time they appear. They never link to outside websites;
  if something is worth knowing, it is written down here.
- A significant design choice gets a record in `docs/adr/`, started from
  `000-template.md`. Records aren't rewritten; a changed choice gets a new one.
- Commit messages: a short summary in sentence case, then a body saying what
  changed and why. Split unrelated changes into separate commits.
- Don't add AI attribution or co-author lines to commits or pull requests.
- Never commit secrets or real log files. `.gitignore` covers the common cases,
  but check what you're adding.
