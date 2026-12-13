# Changes

Each release, newest first. The design behind every change is in `docs/ARCHITECTURE.md`, and
each significant choice has a decision record in `docs/adr/`.

## 0.1.0, 13 December 2026

The first public release: open and search multi-gigabyte log files in the browser, without
uploading them.

### Opening files

- JSON lines, logfmt and CSV, recognised from the file itself, and anything else as plain text.
- gzip files, unpacked once into the browser's private storage.
- Every CPU core reads its own slice of the file; a 2 GB file scrolls about a second after opening.
- CSV values that span several lines stay whole, even where a slice starts inside one.
- Several files at once, up to 16, merged into one list in time order.

### Searching

- A search language for fields and text: comparisons, `CONTAINS`, regular expressions, `IN`,
  `EXISTS`, durations, `@ts` for the timestamp, with mistakes underlined where they are.
- Up to eight fields kept in memory, picked automatically and changeable, so searches on them are
  answered in milliseconds, usually without reading the file again.
- Text searches on every core, reading only what memory can't settle.
- A timeline of lines or matches over time; drag across it to search a stretch of time.
- Counts of a field's values, among every line or a search's matches.

### Trying and measuring it

- A sample outage, made in the page, with three searches that find its cause.
- A search speed test and a scroll test on the File page, and a file reading speed test.
- Remember a file to reopen it from a saved index in this browser; nothing is saved unless asked.
- A panel listing everything bytesift stores in the browser, with a way to delete it.

### Privacy

- The page carries a security policy that lets it load only its own files and send nothing
  anywhere. The File page counts requests, so anyone can check.
- Log text is only ever shown as text, and never appears in error messages or the console.

### Checks

- Every search and count is checked against a separate TypeScript version, on generated and
  deliberately awkward files, and on five sets of merged files.
- The built site is checked the same way in Chromium, Firefox and WebKit.

### Known limits

- Files are read as they are when opened; following a growing file isn't supported.
- Fields are read only from JSON lines, logfmt and CSV with commas and a header row.
- Desktop browsers only: Chrome and Edge 108, Firefox 114 and Safari 16.4 or later. Speed is
  measured in Chrome and Edge; Firefox and Safari are still to be measured on real machines.
