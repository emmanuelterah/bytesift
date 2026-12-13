# ADR-027: The sample outage and the speed test run in the page

- **Status:** Accepted
- **Date:** 2026-12-13

## Context

Section 12 promised a sample that tells a story, an outage someone can solve in three
searches, and that the generator would run inside the web app. Section 11 described the
searches to time, run three times to warm up and ten for real. Until now, trying bytesift
meant installing Rust to make a file, and timing it meant reading the speed test page, which
measures only how fast the browser reads a file.

Two ways to offer the sample: ship a file with the site, or make it in the page. A 64 MB file
would make the site far larger for everyone, and compressed it would still be several
megabytes, downloaded whether or not anyone wants it.

## Decision

- **The generator tells the outage story** as a second scenario, `--scenario outage`, alongside
  the ordinary traffic. Ledger's release starts at 11:08, its connection pool runs out at
  11:12, payments time out from 11:13 and the gateway returns 502s; the rollback at 11:42 ends
  it. It is pinned by its own fingerprint test, like the traffic.
- **The page makes it with the same Rust code,** in the coordinator, 4 MB at a time with
  progress, from seed 42 at 64 MB, as JSON lines held in memory. Nothing is downloaded or
  written to storage. The welcome screen offers "Open a sample outage".
- **A guide sits above the sample's lines** with the three searches, each run with a click,
  and what each one finds. It can be put away.
- **The File page has a search speed test:** the four searches of §11, each run three times to
  warm up and ten times for real on every open file, fresh each time, never reused or
  narrowed. It shows the typical time and the slow end of each, and saves them as a report
  with this browser and the files. The search on screen is left as it was.

## Consequences

- The sample costs the site nothing: the generator adds a few kilobytes to the engine.
- The sample made in the page is the generator's, byte for byte: the browser check (ADR-028)
  opens it in all three engines and compares its line count and the first step's matches with
  `bytesift-gen --scenario outage --size-mb 64 --seed 42`.
- The sample takes 64 MB of the page's memory while open. Making it takes about a second.
- The speed test times searches the way the page runs them, so its figures include the
  coordinator and messages between workers, which is what someone using bytesift waits for.
