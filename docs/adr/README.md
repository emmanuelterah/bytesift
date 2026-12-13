# bytesift — Decision records

Each file here records one significant choice: what problem needed it, what I chose, and what
that costs. They're short on purpose; the full design is in
[`docs/ARCHITECTURE.md`](../ARCHITECTURE.md), and a § number in a record, like §6.5, points to
a section there.

A record is never rewritten to say something different. If a choice changes, a new record
replaces it, and the old one's status says which. New records start from
[`000-template.md`](000-template.md).

| Record | Decision | Status |
| --- | --- | --- |
| [ADR-001](001-independent-shards.md) | Independent workers that share nothing | Accepted |
| [ADR-002](002-core-without-browser-code.md) | An engine with nothing browser-specific in it | Accepted |
| [ADR-003](003-sparse-index.md) | A sparse index: where every 64th record starts | Accepted |
| [ADR-004](004-format-decides-record-ends.md) | Each file format decides where a record ends | Accepted |
| [ADR-005](005-csv-cuts-guessed-then-checked.md) | CSV cuts are guessed, then checked | Accepted |
| [ADR-006](006-gzip-unpacked-once.md) | Gzipped files are unpacked once, into the browser's private storage | Accepted |
| [ADR-007](007-stream-to-index-slice-for-screen.md) | Shards index by streaming; the screen reads slices | Accepted |
| [ADR-008](008-own-scrolling.md) | The log view does its own scrolling | Accepted |
| [ADR-009](009-keep-useful-fields-in-memory.md) | The most useful fields are kept in memory | Accepted |
| [ADR-010](010-fields-in-a-second-pass.md) | Fields are filled in a second pass | Accepted |
| [ADR-011](011-short-lines-may-exceed-memory-budget.md) | Files of very short lines may go over the memory budget | Accepted |
| [ADR-012](012-hand-written-search-reader.md) | A hand-written search reader | Accepted |
| [ADR-013](013-standard-form-sent-to-shards.md) | Searches reach the shards as their standard form | Accepted |
| [ADR-014](014-matches-as-bits-per-shard.md) | Each shard keeps its matches as one bit per row | Accepted |
| [ADR-015](015-regex-crate-cut-down.md) | The regex crate, cut down, over regex-lite | Accepted |
| [ADR-016](016-answers-checked-against-baseline.md) | Answers are checked against an independent TypeScript version | Accepted |
| [ADR-017](017-security-policy-in-the-page.md) | The security policy is written into the page | Accepted |
| [ADR-018](018-browser-minimums.md) | Browser minimums: Chrome and Edge 108, Firefox 114, Safari 16.4 | Accepted |
| [ADR-019](019-graphite-and-porcelain.md) | One design system in two appearances, graphite and porcelain | Accepted |
| [ADR-020](020-a-page-for-each-part.md) | A page each for the lines, the timeline and the file | Accepted |
| [ADR-021](021-finishing-pass.md) | Headline figures, a search field that helps, a welcome screen | Accepted |
| [ADR-022](022-review-against-apples-guidelines.md) | A review against Apple's guidelines: selection, system appearance, one main action | Accepted |
| [ADR-023](023-counting-groups-values-as-equals-does.md) | Counting groups values the way `==` compares them, from memory where it's exact | Accepted |
| [ADR-024](024-several-files-one-order.md) | Several files in one order: take the earliest next line, a byte a line | Accepted |
| [ADR-025](025-searching-several-files.md) | Searching several files: each reads the search, matches follow the merged order | Accepted |
| [ADR-026](026-saved-indexes-only-when-asked.md) | Saved indexes, only when asked, checked before they're used | Accepted |
| [ADR-027](027-sample-and-speed-test-in-the-page.md) | The sample outage and the speed test run in the page | Accepted |
| [ADR-028](028-checking-three-browser-engines.md) | Checking the built site in three browser engines against the baseline | Accepted |
