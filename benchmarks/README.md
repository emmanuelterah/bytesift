# Benchmarks

Every speed figure I publish for bytesift is measured, never estimated. Test
files can be recreated exactly from a seed, and comparisons are made against a
fair alternative rather than a deliberately slow one. The full approach is
written up under "Measuring speed honestly" in `docs/ARCHITECTURE.md`.

## The file-reading speed test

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

### Running it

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

### What the results file contains

The saved JSON records the browser's user-agent string, the number of logical
CPU cores, approximate memory where the browser reveals it, the file size,
the settings, every individual run time, and the git commit the page was
built from. It never records the file's name or contents. If the page wasn't
built from a git checkout, the commit shows as "unknown".

### Safari

Safari only runs on macOS, so the Safari numbers need a Mac. The WebKit engine
that testing tools provide on Windows and Linux is close to Safari but not the
same, so its results can't stand in for Safari's.

## Results so far

The first results, from Chrome and Edge on an 8-core Windows machine, are in
`results/`, and the "Milestone 1 results" section of `docs/ARCHITECTURE.md`
explains what they showed. Firefox and Safari still need runs on real
machines; their reports are welcome.

## Folders

- `data/`: generated test files. Never committed.
- `results/`: saved results, one file per run, named by browser and date.
