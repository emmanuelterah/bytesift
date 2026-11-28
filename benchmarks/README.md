# Benchmarks

Every speed figure I publish for bytesift is measured, never estimated. Test files
can be recreated exactly from a seed, and comparisons are made against a fair
alternative rather than a deliberately slow one. The full approach is written
up under "Measuring speed honestly" in `docs/ARCHITECTURE.md`.

## The first thing to measure

Before I build anything else, I need to know how fast each browser can read
a local file, because nothing bytesift does can be faster than that. The test
reads a large file 4 MB at a time, first with one worker and then with one
worker per core, in Chrome, Firefox and Safari.

Start by making a test file and timing the command-line tool on it, which
shows what the same machine can do outside a browser:

```sh
cargo run --release -p bytesift-gen -- --size-mb 1024 --seed 42 --out data/1g.jsonl
cargo run --release -p bytesift-cli -- index data/1g.jsonl
```

Test files go in `data/`, which is never committed. Finished results go in
`results/`, one file per run, recording the machine, the browser and its
version, and the code version they were measured on.
