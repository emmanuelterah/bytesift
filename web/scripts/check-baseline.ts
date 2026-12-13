/**
 * The gate: bytesift must give the same answers as the plain TypeScript
 * baseline on every test file.
 *
 * Makes the test files (generated JSON lines, CSV and logfmt, and an awkward
 * file of each format, made here), runs every search through bytesift's
 * command-line tool and through the baseline, and compares every matching
 * row. Then counts fields' values, among every row and among some searches'
 * matches, and compares every value's count. Searches and fields that aren't
 * valid must be refused by both. Exits with 1 if any answer differs.
 *
 * Then opens sets of files together and compares the merged order, line by
 * line, with the baseline's merge.
 *
 * Run from `web/`: `npm run check-baseline`, or `npm run check-baseline -- awkward`
 * for only the files whose names contain `awkward`, or `-- merge` for only the
 * merges. A search must fit on one
 * line, since the command-line tool reads them one per line.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { mergeFiles } from "../src/baseline/merge";
import {
  countValues,
  openFile,
  searchRows,
  SearchMistake,
  type Counted,
  type Format,
  type OpenFile,
} from "../src/baseline/index";

const ROOT = resolve(process.cwd(), "..");
const DIR = join(tmpdir(), "bytesift-gate");
const BIN = join(ROOT, "target", "release");
const exe = process.platform === "win32" ? ".exe" : "";
/** The most distinct values one shard counts, as in the engine. */
const MAX_DISTINCT = 100_000;
/** Searches whose matches each field is counted among, besides every row. */
const COUNT_SEARCHES = 3;
/** Size of each generated file. */
const GENERATED_MB = "20";
/** Random searches added to each file's own list. */
const RANDOM_SEARCHES = 120;

/** A small seeded generator, so every run makes the same files and searches. */
function random(seed: number) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (n: number) => Math.floor(next() * n);
  const pick = <T>(items: readonly T[]): T => items[below(items.length)]!;
  return { next, below, pick };
}

type Rng = ReturnType<typeof random>;

/** Searches built from `atoms`, joined by AND, OR and NOT. */
function combine(rng: Rng, atoms: string[], count: number): string[] {
  const one = (depth: number): string => {
    if (depth === 0 || rng.below(3) === 0) {
      const atom = rng.pick(atoms);
      return rng.below(4) === 0 ? `NOT ${atom}` : atom;
    }
    const parts = Array.from({ length: 2 + rng.below(2) }, () => one(depth - 1));
    const joined = parts.join(rng.below(2) === 0 ? " AND " : " OR ");
    return rng.below(4) === 0 ? `NOT (${joined})` : `(${joined})`;
  };
  return Array.from({ length: count }, () => one(3));
}

/** Conditions on the generated files' fields; `msg` is logfmt's message. */
function generatedAtoms(message: string): string[] {
  return [
    "status >= 500", "status == 200", "status != 201", "status IN (404, 502, 503)",
    'status == "500"', 'status > "x"', 'status CONTAINS "0"', "status EXISTS",
    'status =~ "^5\\d\\d$"', "latency_ms > 1200", "latency_ms <= 15", "latency_ms > 1.5s",
    "latency_ms == true", 'level == "ERROR"', 'level != "INFO"', 'level IN ("WARN", "ERROR")',
    'level == "error"', 'level ICONTAINS "err"', 'level > "INFO"', 'service == "auth"',
    'service IN ("healthcheck", "probe")', 'service CONTAINS "gate"',
    'service ICONTAINS "LEDGER"', 'service < "b"', 'path == "/healthz"',
    'path CONTAINS "/api/v2/"', 'path =~ "^/api/v2/pay"', 'path !~ "health"',
    `${message} CONTAINS "timeout"`, `${message} == "request completed"`,
    `${message} =~ "(?i)CONNECTION (reset|refused)"`, '@ts >= "2026-11-28T09:00:00Z"',
    '@ts < "2026-11-28T08:30:00Z"', 'ts > "2026-11-28T10:00:00Z"', 'ts == "junk"',
    'ts != "junk"', "ts > 1795850000", 'trace_id CONTAINS "ab"',
    'trace_id =~ "^[0-9a-f]{4}7"', "nothing EXISTS", "NOT nothing EXISTS", '"timeout"',
    '"payments"', '"connection reset"', '"bad gateway"', "retry == true", "retry EXISTS",
  ];
}

/** Searches every file must refuse, the engine and the baseline alike. */
const INVALID = [
  "status >> 500", '""', "x IN ()", "x IN (1,)", 'x =~ "("', '@ts > "yesterday"', "a..b == 1",
  "level == ERROR", "(a == 1", "a == 1 OR", 'x CONTAINS ""', "latency > 12xs", "== 5",
  'x =~ "\\p{Greek}"', "cats NOT IN (1)", '"status" == 500', `${"(".repeat(65)}a${")".repeat(65)}`,
];

/** An awkward JSON line for row `r`. */
function awkwardJson(r: number, rng: Rng): string {
  const base = Date.UTC(2026, 10, 28) + r * 1000;
  const iso = (ms: number) => new Date(ms).toISOString();
  const ts = rng.pick([
    `"${iso(base)}"`, `"${iso(base).replace("Z", "+03:00")}"`, String(Math.floor(base / 1000)),
    `"${base}"`, '"not a time"', "null", `"${iso(base + 40 * 86400000)}"`,
    `"${iso(base).replace("T", " ").replace(".", ",").replace("Z", "")}"`,
  ]);
  const level = rng.pick(['"INFO"', '"info"', '"ERROR"', '"error"', "50", '"Warn"', '"weird"']);
  const n = rng.pick([
    '"500"', "null", "1200.0001", "16777217", "-0.0", '"abc"', "1e3", "3.4e39", " 42 ",
    String(rng.below(2000)), String(rng.below(2000)), '"  7 "', "0.1",
  ]);
  const text = rng.pick([
    '"caf\\u00e9"', '"say \\"hi\\""', "500", "true", `"v${r % 300}"`, '"auth"', '"x\\ny"',
    '"\\ud83d\\ude00 grin"', '"lone \\ud800 half"', '"café"', '"tab\\tand\\\\slash"',
    '"connection reset"', '"\\u0063onnection reset"',
  ]);
  const fields = [
    `"ts":${ts}`, `"level":${level}`, `"n":${n}`, `"text":${text}`,
    `"http":{"status":${200 + rng.below(4) * 100},"m":"GET","in":{"x":[1,{"y":2}]}}`,
    `"flag":${rng.pick(["true", "false", '"true"'])}`,
  ];
  if (rng.below(5) === 0) fields.push('"http.status":999');
  if (rng.below(6) === 0) fields.unshift(`"n":${rng.below(5)}`);
  if (rng.below(8) === 0) fields.push('"t\\u0065xt":"escaped key"');
  if (rng.below(9) === 0) fields.splice(1 + rng.below(fields.length - 1), 1);
  const line = `{${fields.join(", ")}}`;
  switch (r % 61) {
    case 0:
      return line.slice(0, Math.floor(line.length / 2));
    case 1:
      return "a plain line, not JSON at all";
    case 2:
      return `${line} trailing`;
    case 3:
      return `${line}\r`;
    case 4:
      return "";
    default:
      return line;
  }
}

/** An awkward logfmt record for row `r`. */
function awkwardLogfmt(r: number, rng: Rng): string {
  const iso = new Date(Date.UTC(2026, 10, 28) + r * 1000).toISOString();
  const unix = Math.floor(Date.UTC(2026, 10, 28) / 1000) + r;
  const parts = [rng.pick([`ts=${iso}`, `ts="${iso}"`, "ts=junk", `ts=${unix}`])];
  parts.push(rng.pick(["level=info", "level=ERROR", 'level="warn"', "lvl=x", "level="]));
  parts.push(rng.pick([
    'msg="connection \\"reset\\" by peer"', 'msg="caf\\u00e9 closed"', "msg=timeout",
    `msg="request ${rng.below(50)} done"`, 'msg="unclosed', "msg=a=b", 'msg=""',
  ]));
  if (rng.below(3) === 0) parts.push("debug");
  if (rng.below(4) === 0) parts.push(`debug=${rng.pick(["true", "false", '"true"'])}`);
  parts.push(`status=${rng.pick(["200", "404", "500", "503", '"500"', "abc"])}`);
  if (rng.below(5) === 0) parts.push("status=999");
  const line = parts.join(rng.pick([" ", "  ", "\t"]));
  return r % 47 === 0 ? `${line}\r` : r % 53 === 0 ? "" : line;
}

/** An awkward CSV record for row `r`, after the header `AWKWARD_CSV_HEADER`. */
const AWKWARD_CSV_HEADER = "ts,level,n,text,flag,ts";
function awkwardCsv(r: number, rng: Rng): string {
  const iso = new Date(Date.UTC(2026, 10, 28) + r * 1000).toISOString();
  const cells = [
    rng.pick([iso, `"${iso}"`, "junk", ""]),
    rng.pick(["INFO", "error", '"WARN"', "50"]),
    rng.pick(["500", '"500"', "1e3", "abc", "", " 12 "]),
    rng.pick([
      "plain", '"with, comma"', '"say ""hi"""', '"two\nlines"', '"café"', '""""',
      '"connection reset"', 'a"b', "auth",
    ]),
    rng.pick(["true", "false", '"true"']),
    "second ts",
  ];
  if (rng.below(10) === 0) cells.length = 3;
  if (rng.below(12) === 0) cells.push("extra");
  const line = cells.join(",");
  return r % 41 === 0 ? `${line}\r` : line;
}

const AWKWARD_JSON_ATOMS = [
  "n > 1200", "n >= 1200.0001", "n == 1200.0001", "n == 16777217", "n != 16777217", "n == 0",
  "n == 500", 'n == "500"', "n < -1", "n > 1e38", 'n == "abc"', 'n != "abc"', 'n CONTAINS "5"',
  "n EXISTS", "n == 42", 'n == "7"', "n == 0.1", 'level == "ERROR"', 'level == "error"',
  "level == 50", 'level ICONTAINS "warn"', 'level != "INFO"', 'level > "a"', 'text == "café"',
  'text == "say \\"hi\\""', "text == 500", "text == true", 'text CONTAINS "v1"',
  'text ICONTAINS "AUTH"', 'text CONTAINS "x\\ny"', 'text CONTAINS "😀"', 'text CONTAINS "\\"',
  'text =~ "^caf"', 'text =~ "é"', 'text =~ "x.y"', "text EXISTS", '@ts >= "2026-11-28T02:00:00Z"',
  '@ts < "2026-11-28T00:10:00Z"', '@ts == "2026-11-28T00:00:05Z"', 'ts == "not a time"',
  'ts != "not a time"', "ts > 1795824200", 'ts > "2026-11-28T03:00:00+03:00"', "ts EXISTS",
  "http.status == 300", "http.status == 999", "`http.status` EXISTS", 'http.m == "GET"',
  "http.in.x EXISTS", "http.in EXISTS", "flag == true", 'flag == "true"', "flag != false",
  '"café"', '"say \\"hi"', '"connection reset"', '"plain line"', '"escaped key"',
  'text =~ "(?i)^CONNECTION"', "missing EXISTS",
];

const AWKWARD_LOGFMT_ATOMS = [
  "debug == true", 'debug == "true"', "debug != true", "debug EXISTS", "NOT debug EXISTS",
  'msg CONTAINS "reset"', 'msg == "timeout"', 'msg =~ "^caf"', '"\\"reset\\""', '"café"',
  '"timeout"', "status == 500", "status >= 500", 'status == "abc"', 'level == "warn"',
  'level ICONTAINS "ERR"', 'level == ""', "level EXISTS", '@ts >= "2026-11-28T00:30:00Z"',
  'ts == "junk"', 'msg == "a=b"', 'msg == ""', "msg EXISTS", '"unclosed"',
];

const AWKWARD_CSV_ATOMS = [
  'text == "with, comma"', 'text == "say \\"hi\\""', 'text CONTAINS "lines"', 'text == "\\""',
  'text == "café"', 'text == "a\\"b"', '"connection reset"', '"say \\"hi"', 'level == "WARN"',
  "level == 50", 'level ICONTAINS "err"', "n == 500", "n == 1000", 'n == "abc"', "n == 12",
  "n EXISTS", 'n == ""', "flag == true", '@ts >= "2026-11-28T03:00:00Z"', 'ts == "junk"',
  "ts EXISTS", "extra EXISTS", '"extra"', '"second ts"',
];

/** Rows at the start of each awkward file written plainly, for detection. */
const TAME_ROWS = 60;

/** A plain record of each format, for the start of an awkward file. */
const TAME: Partial<Record<Format, (r: number) => string>> = {
  jsonl: (r) => `{"ts":"${new Date(Date.UTC(2026, 10, 28) + r * 1000).toISOString()}","n":${r}}`,
  logfmt: (r) =>
    `ts=${new Date(Date.UTC(2026, 10, 28) + r * 1000).toISOString()} level=info status=200`,
  csv: (r) => `${new Date(Date.UTC(2026, 10, 28) + r * 1000).toISOString()},INFO,${r},plain,true,x`,
};

/** Fields counted in every file, whatever its format; none must be refused. */
const NOT_FIELDS = ["a == 1", "a OR b", "NOT a", '"a"', "a EXISTS OR b"];

/** Fields counted in the generated files; `msg` is logfmt's message. */
function generatedFields(message: string): string[] {
  return ["level", "service", "status", "latency_ms", "path", message, "ts", "trace_id", "nothing"];
}

const AWKWARD_FIELDS: Partial<Record<Format, string[]>> = {
  jsonl: ["n", "level", "text", "ts", "flag", "http.status", "`http.status`", "http.m", "http.in"],
  logfmt: ["debug", "msg", "status", "level", "ts", "lvl"],
  csv: ["ts", "level", "n", "text", "flag", "extra"],
};

interface TestFile {
  name: string;
  path: string;
  format: Format;
  searches: string[];
  /** Fields to count, each among every row and a few searches' matches. */
  fields: string[];
}

function run(command: string, args: string[]): string {
  return execFileSync(command, args, { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 30 });
}

function makeFiles(): TestFile[] {
  mkdirSync(DIR, { recursive: true });
  const files: TestFile[] = [];
  const generated: [Format, string, number][] = [
    ["jsonl", "message", 31],
    ["csv", "message", 32],
    ["logfmt", "msg", 33],
  ];
  for (const [format, message, seed] of generated) {
    const path = join(DIR, `generated.${format}`);
    run(join(BIN, `bytesift-gen${exe}`), [
      "--size-mb", GENERATED_MB, "--seed", String(seed), "--format", format, "--out", path,
    ]);
    const atoms = generatedAtoms(message);
    const searches = [...atoms, ...combine(random(seed), atoms, RANDOM_SEARCHES)];
    const fields = generatedFields(message);
    files.push({ name: `generated ${format}`, path, format, searches, fields });
  }
  const awkward: [Format, string, (r: number, rng: Rng) => string, string[], number][] = [
    ["jsonl", "", awkwardJson, AWKWARD_JSON_ATOMS, 5 * 4096 + 123],
    ["logfmt", "", awkwardLogfmt, AWKWARD_LOGFMT_ATOMS, 3 * 4096 + 7],
    ["csv", `${AWKWARD_CSV_HEADER}\n`, awkwardCsv, AWKWARD_CSV_ATOMS, 3 * 4096 + 11],
  ];
  awkward.forEach(([format, header, line, atoms, rows], i) => {
    const rng = random(1000 + i);
    const tame = TAME[format]!;
    // The first rows are plain, so the format is recognised from them.
    const record = (r: number) => (r < TAME_ROWS ? tame(r) : line(r, rng));
    const text = header + Array.from({ length: rows }, (_, r) => record(r)).join("\n") + "\n";
    const path = join(DIR, `awkward.${format}`);
    writeFileSync(path, text);
    const searches = [...atoms, ...combine(random(2000 + i), atoms, RANDOM_SEARCHES)];
    const fields = AWKWARD_FIELDS[format]!;
    files.push({ name: `awkward ${format}`, path, format, searches, fields });
  });
  return files;
}

/** bytesift's answer to each search: its rows, or `null` if it refused it. */
function engineAnswers(file: TestFile, searches: string[]): {
  timestamp: string | null;
  answers: (number[] | null)[];
} {
  const list = join(DIR, "searches.txt");
  writeFileSync(list, searches.join("\n") + "\n");
  const lines = run(join(BIN, `bytesift${exe}`), ["rows", file.path, list]).trimEnd().split("\n");
  const timestamp = lines.shift()!.replace(/^timestamp /, "");
  const answers = lines.map((line) =>
    line.startsWith("error ") ? null : line.split(" ").slice(1).map(Number),
  );
  return { timestamp: timestamp === "-" ? null : timestamp, answers };
}

/** bytesift's count for each `[field, search]`, or `null` where it refused it. */
interface EngineCount {
  counted: Counted;
  uncounted: number;
}

function engineCounts(file: TestFile, asks: [string, string][]): (EngineCount | null)[] {
  const list = join(DIR, "counts.txt");
  writeFileSync(list, asks.map(([field, search]) => `${field}\t${search}`).join("\n") + "\n");
  const lines = run(join(BIN, `bytesift${exe}`), ["counts", file.path, list]).split("\n");
  lines.shift(); // The timestamp, as for searches.
  const answers: (EngineCount | null)[] = [];
  const unescape = (text: string) =>
    text.replace(/\\(.)/g, (_, c: string) => ({ n: "\n", r: "\r", t: "\t" })[c] ?? c);
  while (answers.length < asks.length) {
    const head = lines.shift();
    if (head === undefined) throw new Error("bytesift printed fewer counts than were asked for.");
    if (head.startsWith("error ")) {
      answers.push(null);
      continue;
    }
    const numbers = head.split(" ").slice(1).map(Number);
    const [rows, missing, uncounted] = numbers as [number, number, number];
    const counted: Counted = { rows, missing, texts: new Map(), numbers: new Map() };
    for (let line = lines.shift(); line !== "end"; line = lines.shift()) {
      if (line === undefined) throw new Error("A count from bytesift ended early.");
      const [kind, n] = line.split(" ", 2) as [string, string];
      const value = line.slice(kind.length + n.length + 2);
      if (kind === "n") counted.numbers.set(Number(value), Number(n));
      else counted.texts.set(unescape(value), Number(n));
    }
    answers.push({ counted, uncounted });
  }
  return answers;
}

/**
 * Why bytesift's count differs from the baseline's, or null if it agrees.
 * Past the limit of distinct values the counts are partial, so then every
 * value bytesift did count must match, and the baseline must have found
 * more than the limit.
 */
function countDifference(mine: Counted, theirs: EngineCount): string | null {
  const { counted, uncounted } = theirs;
  if (mine.rows !== counted.rows || mine.missing !== counted.missing) {
    return `rows ${mine.rows} and ${counted.rows}, missing ${mine.missing} and ${counted.missing}`;
  }
  const distinct = (c: Counted) => c.texts.size + c.numbers.size;
  if (uncounted > 0 && distinct(mine) <= MAX_DISTINCT) {
    return `bytesift left ${uncounted} rows uncounted with ${distinct(mine)} distinct values`;
  }
  if (uncounted === 0 && distinct(mine) !== distinct(counted)) {
    return `${distinct(mine)} distinct values in the baseline, ${distinct(counted)} in bytesift`;
  }
  for (const [kind, theirsMap, mineMap] of [
    ["number", counted.numbers, mine.numbers],
    ["text", counted.texts, mine.texts],
  ] as const) {
    for (const [value, n] of theirsMap as Map<string | number, number>) {
      const m = (mineMap as Map<string | number, number>).get(value);
      if (m !== n) return `${kind} ${JSON.stringify(value)}: baseline ${m ?? 0}, bytesift ${n}`;
    }
  }
  let sum = uncounted + counted.missing;
  for (const n of [...counted.numbers.values(), ...counted.texts.values()]) sum += n;
  return sum === counted.rows ? null : `bytesift's counts add up to ${sum} of ${counted.rows} rows`;
}

/** Counts every field of `file` and compares; returns how many agreed, of how many. */
function checkCounts(file: TestFile, open: OpenFile, onFailure: () => boolean): [number, number] {
  const rng = random(file.path.length * 7919);
  const asks: [string, string][] = [];
  for (const field of file.fields) {
    asks.push([field, ""]);
    for (let k = 0; k < COUNT_SEARCHES; k++) asks.push([field, rng.pick(file.searches)]);
  }
  for (const field of NOT_FIELDS) asks.push([field, ""]);
  const answers = engineCounts(file, asks);
  let agreed = 0;
  asks.forEach(([field, search], i) => {
    let mine: Counted | null;
    try {
      mine = countValues(open, field, search);
    } catch (err) {
      if (!(err instanceof SearchMistake)) throw err;
      mine = null;
    }
    const theirs = answers[i] ?? null;
    const why =
      mine === null || theirs === null
        ? mine === theirs
          ? null
          : `baseline ${mine === null ? "refused it" : "counted it"}, ` +
            `bytesift ${theirs === null ? "refused it" : "counted it"}`
        : countDifference(mine, theirs);
    if (why === null) {
      agreed++;
      return;
    }
    if (!onFailure()) return;
    console.log(`\nDIFFERENT count on ${file.name}: ${field} among ${search}\n  ${why}`);
  });
  return [agreed, asks.length];
}

/** Size of each file in the merge sets: big enough for many blocks. */
const MERGE_MB = "4";

/** A set of files to open together, and what each is. */
interface MergeSet {
  name: string;
  files: { path: string; format: Format }[];
}

/** Writes `lines` to `name` in the test folder, returning its path. */
function writeLines(name: string, lines: string[]): string {
  const path = join(DIR, name);
  writeFileSync(path, lines.join("\n") + "\n");
  return path;
}

/** The merge sets, made from small generated files and changed copies of them. */
function makeMergeSets(): MergeSet[] {
  const make = (format: Format, seed: number, name: string) => {
    const path = join(DIR, name);
    run(join(BIN, `bytesift-gen${exe}`), [
      "--size-mb", MERGE_MB, "--seed", String(seed), "--format", format, "--out", path,
    ]);
    return path;
  };
  const jsonl = make("jsonl", 41, "merge-a.jsonl");
  const csv = make("csv", 42, "merge-b.csv");
  const logfmt = make("logfmt", 43, "merge-c.log");
  const lines = (path: string) => readFileSync(path, "utf8").split("\n").filter((l) => l !== "");

  // A copy: every line ties with the same line of the original.
  const copy = writeLines("merge-a2.jsonl", lines(jsonl));
  const nextDay = writeLines(
    "merge-d.jsonl",
    lines(jsonl).map((l) => l.replace("2026-11-28T", "2026-11-29T")),
  );
  // Every 37th line loses its time, and every 250th swaps with the one before.
  const rough = lines(logfmt).map((l, i) => (i % 37 === 5 ? l.replace(/^ts=\S+ /, "") : l));
  for (let i = 250; i < rough.length; i += 250) {
    [rough[i - 1], rough[i]] = [rough[i]!, rough[i - 1]!];
  }
  const roughPath = writeLines("merge-e.log", rough);
  const rng = random(44);
  const shuffled = lines(jsonl).slice(0, 3000);
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rng.next() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
  }
  const shuffledPath = writeLines("merge-f.jsonl", shuffled);
  const plain = writeLines(
    "merge-g.txt",
    Array.from({ length: 5000 }, (_, i) => `plain line ${i} with no fields`),
  );
  const junk = writeLines(
    "merge-h.jsonl",
    lines(jsonl).slice(0, 2000).map((l) => l.replace(/"ts":"[^"]*"/, '"ts":"junk"')),
  );
  return [
    {
      name: "overlapping formats",
      files: [
        { path: jsonl, format: "jsonl" },
        { path: csv, format: "csv" },
        { path: logfmt, format: "logfmt" },
      ],
    },
    {
      name: "back to back",
      files: [
        { path: nextDay, format: "jsonl" },
        { path: csv, format: "csv" },
      ],
    },
    {
      name: "untimed and jittered",
      files: [
        { path: roughPath, format: "logfmt" },
        { path: jsonl, format: "jsonl" },
      ],
    },
    {
      name: "placed after",
      files: [
        { path: shuffledPath, format: "jsonl" },
        { path: plain, format: "text" },
        { path: csv, format: "csv" },
        { path: junk, format: "jsonl" },
      ],
    },
    {
      name: "tied times",
      files: [
        { path: copy, format: "jsonl" },
        { path: jsonl, format: "jsonl" },
        { path: csv, format: "csv" },
      ],
    },
  ];
}

/**
 * Searches run across every merge set: conditions on fields some files have
 * and others don't, `@ts`, which a file without a timestamp can't run, and
 * searches every file must refuse.
 */
const MERGE_SEARCHES = [
  ...generatedAtoms("message").filter((_, i) => i % 3 === 0),
  'msg CONTAINS "ok"',
  'message == "ok" OR msg == "ok"',
  '@ts >= "2026-11-28T10:00:00Z" AND level == "ERROR"',
  "NOT @ts EXISTS",
  '"plain line 1"',
  "",
  ...INVALID,
];

/** Each search's matches across a set: `[file, row]` in merged order, or null if refused. */
type MergedMatches = ([number, number][] | null)[];

/**
 * Merges each set with bytesift and with the baseline, and compares where
 * each file went, the whole order, and every search's matches in that order.
 * Returns a line for the summary table per set, and how many sets differed.
 */
function checkMerges(sets: MergeSet[]): { table: string[]; failed: number } {
  const table: string[] = [];
  let failed = 0;
  const list = join(DIR, "merge-searches.txt");
  writeFileSync(list, MERGE_SEARCHES.join("\n") + "\n");
  for (const set of sets) {
    const started = performance.now();
    process.stdout.write(`Merging ${set.name}… `);
    const out = run(join(BIN, `bytesift${exe}`), [
      "merge",
      "--searches",
      list,
      ...set.files.map((f) => f.path),
    ]);
    const placements: string[] = [];
    const timestamps: (string | null)[] = [];
    const order: number[] = [];
    const theirMatches: MergedMatches = [];
    let given = 0;
    for (const line of out.split("\n")) {
      const parts = line.split(" ");
      if (parts[0] === "file") {
        placements.push(parts[1]!);
        timestamps.push(parts[3] === "-" ? null : parts[3]!);
      } else if (parts[0] === "run") {
        const [file, , lines] = parts.slice(1).map(Number) as [number, number, number];
        for (let k = 0; k < lines; k++) order.push(file);
      } else if (parts[0] === "times") {
        given = Number(parts[1]);
      } else if (parts[0] === "search") {
        theirMatches.push(parts[1] === "refused" ? null : []);
      } else if (parts[0] === "match") {
        const [file, row, lines] = parts.slice(1).map(Number) as [number, number, number];
        const now = theirMatches[theirMatches.length - 1]!;
        for (let k = 0; k < lines; k++) now.push([file, row + k]);
      }
    }
    const opened = set.files.map((f, i) =>
      openFile(new Uint8Array(readFileSync(f.path)), f.format, timestamps[i] ?? null),
    );
    const mine = mergeFiles(opened);
    const placedAlike = mine.placements.every((p, i) => p === placements[i]);
    const at = mine.order.findIndex((f, i) => f !== order[i]);
    const searchesDiffer = searchDifference(opened, mine.order, theirMatches);
    const why = !placedAlike
      ? `placed ${mine.placements.join(", ")} by the baseline, ${placements.join(", ")} by bytesift`
      : mine.order.length !== order.length
        ? `${mine.order.length} lines in the baseline's order, ${order.length} in bytesift's`
        : at >= 0
          ? `line ${at} of the order: file ${mine.order[at]} in the baseline, ` +
            `${order[at]} in bytesift`
          : searchesDiffer;
    const secs = ((performance.now() - started) / 1000).toFixed(1);
    if (why === null) {
      const searched = `${MERGE_SEARCHES.length} searches`;
      console.log(`same order of ${order.length} lines, and ${searched} agree (${secs} s)`);
    } else {
      failed++;
      console.log(`\nDIFFERENT merge of ${set.name}: ${why}`);
    }
    table.push(
      `merge: ${set.name.padEnd(20)} ${String(order.length).padStart(9)} lines  ` +
        `${placements.join(", ")}  ${why === null ? "same order and matches" : "DIFFERENT"}  ` +
        `${given} times read  ${secs} s`,
    );
  }
  return { table, failed };
}

/**
 * Why bytesift's matches across a set differ from the baseline's, or null if
 * every search agrees. The baseline refuses a search only if every file
 * refuses it; a file that refuses has no matches. Its matches are the
 * merged order's lines that its files' searches match, in that order.
 */
function searchDifference(
  files: OpenFile[],
  order: number[],
  theirs: MergedMatches,
): string | null {
  if (theirs.length !== MERGE_SEARCHES.length) {
    return `bytesift answered ${theirs.length} of ${MERGE_SEARCHES.length} searches`;
  }
  for (const [i, text] of MERGE_SEARCHES.entries()) {
    const perFile = files.map((file) => {
      try {
        return new Set(searchRows(file, text) ?? file.records.map((_, row) => row));
      } catch (err) {
        if (!(err instanceof SearchMistake)) throw err;
        return null;
      }
    });
    const mine: [number, number][] | null = perFile.every((m) => m === null) ? null : [];
    if (mine) {
      const rows = files.map(() => 0);
      for (const f of order) {
        const row = rows[f]!++;
        if (perFile[f]?.has(row)) mine.push([f, row]);
      }
    }
    const got = theirs[i] ?? null;
    if (mine === null || got === null) {
      if (mine !== got) {
        return `${JSON.stringify(text)}: ${mine === null ? "refused" : "run"} by the baseline, ` +
          `${got === null ? "refused" : "run"} by bytesift`;
      }
      continue;
    }
    const at = mine.findIndex(([f, r], k) => got[k]?.[0] !== f || got[k]?.[1] !== r);
    if (mine.length !== got.length || at >= 0) {
      const where = at >= 0 ? `, first different at match ${at}` : "";
      return `${JSON.stringify(text)}: ${mine.length} matches in the baseline, ` +
        `${got.length} in bytesift${where}`;
    }
  }
  return null;
}

function main(): void {
  console.log("Building bytesift's command-line tool and sample generator…");
  execFileSync("cargo", ["build", "--release", "-q", "-p", "bytesift-cli", "-p", "bytesift-gen"], {
    cwd: ROOT,
    stdio: "inherit",
  });
  const only = process.argv[2] ?? "";
  const files = makeFiles().filter((f) => f.name.includes(only));
  let failures = 0;
  const table: string[] = [];
  for (const file of files) {
    const started = performance.now();
    process.stdout.write(`Checking ${file.name}… `);
    const searches = [...file.searches, ...INVALID];
    if (searches.some((s) => s.includes("\n"))) throw new Error("A search spans two lines.");
    const { timestamp, answers } = engineAnswers(file, searches);
    const open = openFile(new Uint8Array(readFileSync(file.path)), file.format, timestamp);
    let agreed = 0;
    let matched = 0;
    searches.forEach((search, i) => {
      let mine: number[] | null;
      try {
        mine = searchRows(open, search);
      } catch (err) {
        if (!(err instanceof SearchMistake)) throw err;
        mine = null;
      }
      const theirs = answers[i] ?? null;
      const same =
        (mine === null && theirs === null) ||
        (mine !== null && theirs !== null && mine.length === theirs.length &&
          mine.every((row, k) => row === theirs[k]));
      if (same) {
        agreed++;
        matched += mine?.length ?? 0;
        return;
      }
      failures++;
      if (failures > 20) return;
      console.log(`\nDIFFERENT on ${file.name}: ${search}`);
      if (mine === null || theirs === null) {
        console.log(`  baseline ${mine === null ? "refused it" : `matched ${mine.length}`}, ` +
          `bytesift ${theirs === null ? "refused it" : `matched ${theirs.length}`}`);
        return;
      }
      const only = (a: number[], b: number[]) => a.filter((r) => !b.includes(r)).slice(0, 3);
      console.log(`  baseline matched ${mine.length}, bytesift ${theirs.length}`);
      const extra = [
        ["baseline", only(mine, theirs)],
        ["bytesift", only(theirs, mine)],
      ] as const;
      for (const [who, rows] of extra) {
        for (const row of rows) {
          const text = new TextDecoder().decode(open.records[row]!.bytes).slice(0, 200);
          console.log(`  only ${who}: row ${row}: ${JSON.stringify(text)}`);
        }
      }
    });
    const [counted, counts] = checkCounts(file, open, () => ++failures <= 20);
    const secs = ((performance.now() - started) / 1000).toFixed(1);
    const agreement = `${agreed}/${searches.length} searches, ${counted}/${counts} counts agree`;
    console.log(`${agreement} (${secs} s)`);
    table.push(
      `${file.name.padEnd(18)} ${String(open.records.length).padStart(9)} records  ` +
        `${agreed}/${searches.length} searches agree  ` +
        `${String(matched).padStart(10)} rows  ${counted}/${counts} counts agree  ${secs} s`,
    );
  }
  const merges =
    only === "" || only === "merge" ? checkMerges(makeMergeSets()) : { table: [], failed: 0 };
  console.log(`\n${[...table, ...merges.table].join("\n")}`);
  if (failures > 0 || merges.failed > 0) {
    const merged = `${merges.failed} merges`;
    console.log(`\n${failures} searches or counts, and ${merged}, gave different answers.`);
    process.exit(1);
  }
  console.log("\nEvery search, count and merge gave the same answer.");
}

main();
