# ADR-002: An engine with nothing browser-specific in it

- **Status:** Accepted
- **Date:** 2026-11-28

## Context

The engine has to run in browser workers, but testing and timing code inside a browser is
slow and awkward, and a browser-only engine gives no fair way to see what running in a browser
costs.

## Decision

The engine, `crates/bytesift-core`, works only on bytes it is handed. It never opens files,
reads the clock, touches the network or knows it runs in a browser. Thin adapters connect it to
the outside: `bytesift-wasm` for the browser workers, `bytesift-cli` for the command line. This
is the ports-and-adapters design in `CONTRIBUTING.md` §2.

## Consequences

- The whole engine is tested with `cargo test` on an ordinary machine, in seconds.
- The command-line tool runs the same code, so browser speed can be compared with native speed
  (§13.1), and the answer check can use the command line (ADR-016).
- Logic that creeps into an adapter has to be moved into the core.
