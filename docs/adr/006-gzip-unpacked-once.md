# ADR-006: Gzipped files are unpacked once, into the browser's private storage

- **Status:** Accepted
- **Date:** 2026-11-28

## Context

A gzipped file can only be read from the start; there's no jumping into the middle. Every
jump, scroll and search would otherwise mean decompressing from the beginning.

## Decision

bytesift streams a gzipped file through the browser's built-in decompressor once and writes
the result to the browser's private storage (the Origin Private File System). From then on the
unpacked copy is the file. Each copy is labelled with the original's name, size and
modification time, and written with database-style rules: data first, a "complete" marker
last, under a named lock (§4.4).

## Consequences

- Opening the same gzipped file again skips the unpacking.
- A large file needs room in the browser's storage, so bytesift checks first and stops cleanly if
  it runs out (§14).
- Reading the stored copy is slower than reading a file in place (§13.1), so copies are made only
  for gzip.
