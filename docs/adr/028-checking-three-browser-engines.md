# ADR-028: Checking the built site in three browser engines against the baseline

- **Status:** Accepted
- **Date:** 2026-12-13

## Context

M4 promised tests in three browsers. Until now each engine was tried by hand: I opened files
in Chromium, Firefox and WebKit and compared what I saw. That catches a crash but not a wrong
count, and it isn't repeated when the code changes. The gate (ADR-016) checks the engine's
answers thoroughly, but through the command line, never through the page, the workers and
the browser's storage.

Driving real browsers needs a tool. Playwright drives all three engines from one script, and
its `playwright-core` package has no dependencies of its own and downloads no browsers when
installed.

## Decision

- **`npm run check-browsers` drives the built site** in Playwright's Chromium, Firefox and
  WebKit, each in a profile of its own, through `vite preview`, so the security policy applies.
  It uses the page as a person does: picking files, typing searches, reading the screen.
- **Every answer is compared with the baseline:** each file's line count, a field's values as
  the counts panel shows them, four searches' matches and the first ten rows each shows, on
  JSON lines, CSV, logfmt and gzipped logfmt; the same searches on two files merged; the
  sample outage made in the page; and a file remembered, the page reloaded, and the searches
  run again on the restored file.
- **The page must stay private and quiet:** no network request after loading, and no error
  logged, which includes anything the security policy blocks.
- `playwright-core` is a development dependency, pinned to the version whose browser builds
  are installed (`npx playwright-core install chromium firefox webkit`).

## Consequences

- One command shows the three engines agree with the baseline, through everything a person
  touches. It takes under 30 s per engine on two cores.
- It's run by hand, like the gate, since it needs the browsers installed and takes minutes.
- It checks engines, not branded browsers: Playwright's WebKit is close to Safari but isn't
  Safari, and its builds are newer than the minimums in ADR-018.
- WebKit refuses private storage to a session without a profile, as Safari does in a private
  window, so each engine gets a fresh profile, deleted afterwards.
