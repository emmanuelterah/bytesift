## What this changes

<!-- What and why, in a few sentences. Link the issue it closes, if there is one. -->

## How I checked it

<!-- What you ran and what it showed. CONTRIBUTING.md §10 lists the checks. -->

- [ ] `cargo fmt --all --check`, both `cargo clippy` commands and `cargo test --workspace`
- [ ] `./scripts/check-line-length.sh`
- [ ] `npm run typecheck` and `npm run build` in `web/`
- [ ] `npm run check-baseline`, if it changes what a search or count matches
- [ ] `npm run check-browsers`, if it changes the workers, browser storage or what the page shows
- [ ] Opened a generated sample in `npm run preview`: no console errors, no requests counted
- [ ] Updated `docs/ARCHITECTURE.md`, and added a decision record for a significant choice

## Anything a reviewer should know

<!-- Trade-offs, measurements, or what you weren't sure about. -->
