# ADR-001: Independent workers that share nothing

- **Status:** Accepted
- **Date:** 2026-11-28

## Context

A multi-gigabyte file needs every CPU core, both to read from disk and to compute. Browsers
offer two ways to use several cores from WebAssembly: a pool of threads sharing one block of
memory, or separate workers that only pass messages. Shared memory needs the page to be served
with special security headers (cross-origin isolation), and threads in Rust's WebAssembly
target still need a less stable toolchain.

## Decision

bytesift splits each file into one slice per core, up to eight, and gives each slice to its
own worker, which I call a shard. Every shard runs its own copy of the engine and owns its
slice: its index, its kept fields and its search results. Shards share nothing and never talk
to each other; one coordinator worker splits the file and combines their answers.

## Consequences

- Works on any static web host, with no special headers, and on the stable Rust toolchain.
- Shards read from disk in parallel as well as compute in parallel.
- Anything that spans the whole file, such as a search's results in order or a histogram, is
  combined by the coordinator from per-shard answers (ADR-014).
- Each shard costs about 3.4 MB of engine memory on top of its data (§5.3).
