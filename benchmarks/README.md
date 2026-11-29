# bytesift — Benchmarks

- **What's here:** the two speed tests that closed milestones 1 and 2, how to run them, and
  every saved report.
- **Companion docs:** §11 of [`docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md) (the rules
  for measuring honestly) and §13 there (what each milestone's results showed).

Every speed figure I publish for bytesift is measured, never estimated. Test
files can be recreated exactly from a seed, and comparisons are made against a
fair alternative rather than a deliberately slow one.

---

## 1. Results so far

On an 8-core Windows machine with 32 GB of memory. Firefox and Safari still need runs on real
machines; their reports are welcome.

| Test | Browser | Result | Report |
| --- | --- | --- | --- |
| Reading a 1 GB file as a stream, 8 workers (native tool: 2,223 MB/s) | Chrome | 2,175 MB/s, 98% of native | `results/read-chrome-2026-11-28.json` |
| The same | Edge | 1,967 MB/s, 88% of native | `results/read-edge-2026-11-28.json` |
| Scrolling a 2 GB file of 11.9 million records, 95% of frames, steady and fast | Chrome | 17.0 ms and 17.1 ms at 60 Hz, 0 missed frames | `results/scroll-chrome-2026-11-29.json` |
| The same | Edge | 17.1 ms and 17.0 ms at 60 Hz, 0 missed frames | `results/scroll-edge-2026-11-29.json` |
| Jumping anywhere in that file, 95% of jumps | Chrome, Edge | 17.1 ms, 17.0 ms: the very next frame | The scroll reports |
| Until that file can be scrolled | Chrome, Edge | 1,147 ms, 989 ms | The scroll reports |

---

## 2. The file-reading speed test

Before I build anything else, I need to know how fast each browser can read a
local file, because nothing bytesift does can be faster than that. The speed
test page measures exactly that, and it's the check that closes milestone 1.

It reads the whole file in three different ways that browsers offer workers:

- `slice-arrayBuffer`: one piece at a time with `file.slice().arrayBuffer()`,
  which is how bytesift fetches lines for the screen;
- `stream`: one continuous stream with `file.stream()`, in pieces the browser
  chooses, which is how bytesift's shards index a file;
- `filereadersync`: one piece at a time with the older `FileReaderSync`.

Each method is timed with one worker and with one worker per CPU core. It is
also timed reading from a copy in the browser's private storage, which is
where unpacked gzip files live. Every combination gets 3 warm-up runs and then
10 measured runs, and the page reports the typical (median) speed and the slow
end (the run time 95% of runs beat).

### 2.1 Running it

1. Make a test file of at least 1 GB:

   ```sh
   mkdir -p benchmarks/data
   cargo run --release -p bytesift-gen -- --size-mb 1024 --seed 42 \
     --out benchmarks/data/1g.jsonl
   ```

2. Build and serve the app:

   ```sh
   cd web
   npm run wasm && npm run build && npm run preview
   ```

3. Open the speed test page, `bench.html` on the preview server (there's also
   a "Speed test" link in the app's header). Choose the test file and run it.
   Close other heavy programs first, and keep the laptop plugged in.

4. Save the results and move the file into `benchmarks/results/`. Repeat in
   each browser, on the same machine and with the same file.

To compare with no browser involved at all, time the command-line tool on the
same file:

```sh
cargo run --release -p bytesift-cli -- index benchmarks/data/1g.jsonl
```

### 2.2 What the results file contains

The saved JSON records the browser's user-agent string, the number of logical
CPU cores, approximate memory where the browser reveals it, the file size,
the settings, every individual run time, and the git commit the page was
built from. It never records the file's name or contents. If the page wasn't
built from a git checkout, the commit shows as "unknown".

### 2.3 Safari

Safari only runs on macOS, so the Safari numbers need a Mac. The WebKit engine
that testing tools provide on Windows and Linux is close to Safari but not the
same, so its results can't stand in for Safari's.

---

## 3. The scroll test

Milestone 2 ends when a 2 GB file scrolls smoothly. The scroll test checks
that in the real log view, with the real file, so it measures what you would
feel rather than a stand-in. It's **Run scroll test** on the app's **File**
page, available once a file's fields have been read.

It takes about 16 seconds and touches nothing but the view:

1. **One second idle,** to learn how often your display draws a frame:
   16.7 ms at 60 Hz, 8.3 ms at 120 Hz.
2. **Steady scrolling** for five seconds, two rows a frame, like a mouse
   wheel, starting a quarter of the way into the file.
3. **Fast scrolling** for five seconds, forty rows a frame, like a hard fling
   on a trackpad. This asks for a new page of rows every few frames.
4. **Jumping** for five seconds to a new random place every quarter of a
   second, like dragging the scrollbar, timing how long each jump's rows take
   to appear. The places come from a fixed seed, so every run jumps alike.

It records the time between every pair of frames, and separately the time
bytesift itself spends in each frame. Whatever is left of a frame is the
browser restyling, laying out and painting, so a slow report says whose time
it was.

### 3.1 What counts as smooth

I set these before measuring anything:

- **Steady and fast scrolling:** 95% of frames take no longer than 1.25 of
  your display's frame interval, which is 20.8 ms at 60 Hz.
- **Jumps:** for 95% of jumps, the rows appear within 100 ms.

Opening time and memory are reported but not graded here; how memory is
budgeted is explained in §5 of `docs/ARCHITECTURE.md`.

### 3.2 Running it

1. Make the 2 GB test file:

   ```sh
   cargo run --release -p bytesift-gen -- --size-mb 2048 --seed 42 \
     --out benchmarks/data/2g.jsonl
   ```

2. Build and serve the app (`npm run wasm && npm run build && npm run
   preview` in `web/`), open it, and open the file.
3. Wait until the line above the rows no longer says "Reading the kept
   fields", then open the **File** page, press **Run scroll test** and
   leave the mouse alone until it finishes; it switches to the Lines page
   itself. Keep the window at the size you normally
   use; a taller window draws more rows.
4. Save the results and move the file into `results/`. Repeat in each
   browser.

The saved file records the browser, the number of cores and the screen size,
the file's size, format and number of rows (never its name or contents), how
long opening and reading fields took, memory, every phase's frame times, the
jump times, and the verdict.

### 3.3 In testing tools

The automated browsers that testing tools run, which draw off screen, aren't
fair judges of smoothness. In a two-core Linux test machine, headless Chromium
and Firefox passed easily. Headless WebKit didn't: about 26 ms per frame at the
95th percentile while scrolling steadily. Its report showed bytesift's own
work at 1 ms per frame and the rest going to WebKit painting text in software,
which Safari on a Mac doesn't do. So, as with the speed test, only Safari on a
Mac can answer for Safari.

One real fix came out of it. The log view rebuilt every visible row on every
frame of scrolling; it now keeps one set of row elements and only changes what
they show. That brought headless WebKit's fast scrolling from 36 ms to 24 ms
per frame at the 95th percentile.

---

## 4. Folders

| Folder | What it holds |
| --- | --- |
| `data/` | Generated test files. Never committed |
| `results/` | Saved reports, one file per run, named by test, browser and date: `read-*` for the file-reading test, `scroll-*` for the scroll test |
