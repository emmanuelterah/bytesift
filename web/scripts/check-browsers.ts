/**
 * The browser check: the built site, driven in Chromium, Firefox and WebKit,
 * must give the baseline's answers.
 *
 * Makes generated JSON lines, CSV and logfmt files, a gzipped copy of the
 * logfmt one, and the sample outage, then in each browser engine: opens each
 * file and checks its line count, counts a field's values, runs searches and
 * checks every match count and the first matches shown; opens two files
 * together and checks the merged searches; makes the sample outage in the
 * page and checks it is the generator's; remembers a file, reloads, and
 * checks it opens from its saved index with the same answers, then deletes
 * it. Throughout, the page must make no network request and log no error,
 * which also catches anything the security policy blocks.
 *
 * Run from `web/` after `npm run build`: `npm run check-browsers`, or
 * `npm run check-browsers -- firefox` for one engine. The engines are
 * Playwright's builds, installed with `npx playwright-core install chromium
 * firefox webkit`. Exits with 1 if any answer differs.
 */

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { chromium, firefox, webkit, type BrowserType, type Page } from "playwright-core";
import {
  countValues,
  openFile,
  searchRows,
  type Format,
  type OpenFile,
} from "../src/baseline/index";

const ROOT = resolve(process.cwd(), "..");
const DIR = join(tmpdir(), "bytesift-browsers");
const exe = process.platform === "win32" ? ".exe" : "";
const GEN = join(ROOT, "target", "release", `bytesift-gen${exe}`);
const PORT = 4174;
const URL_ = `http://localhost:${PORT}/`;
const GENERATED_MB = "20";
/** As the page makes it: see `SAMPLE_MEGABYTES` in `App.tsx` and `SampleMaker`. */
const SAMPLE_MB = "64";
const SAMPLE_SEED = "42";
/** Matches whose row numbers are compared with what the page shows first. */
const FIRST_ROWS = 10;
const WAIT_MS = 180_000;

const SEARCHES = [
  "status >= 500",
  'level == "ERROR" AND latency_ms > 1000',
  '"timeout"',
  'service == "payments" OR path CONTAINS "refund"',
];
const COUNTED = "service";

/** A test file, and the baseline's view of it. */
interface TestFile {
  name: string;
  path: string;
  /** The baseline reads this; for gzip, the unpacked bytes. */
  open: OpenFile;
}

function generate(
  format: Format,
  seed: string,
  size: string,
  name: string,
  extra: string[] = [],
): string {
  const path = join(DIR, name);
  const args = ["--size-mb", size, "--seed", seed, "--format", format, "--out", path];
  execFileSync(GEN, [...args, ...extra]);
  return path;
}

function makeFiles(): { files: TestFile[]; sample: OpenFile } {
  mkdirSync(DIR, { recursive: true });
  const files: TestFile[] = [];
  for (const [format, seed, name] of [
    ["jsonl", "61", "generated.jsonl"],
    ["csv", "62", "generated.csv"],
    ["logfmt", "63", "generated.log"],
  ] as const) {
    const path = generate(format, seed, GENERATED_MB, name);
    const bytes = new Uint8Array(readFileSync(path));
    files.push({ name, path, open: openFile(bytes, format, "ts") });
  }
  const logfmt = files[2]!;
  const gz = join(DIR, "generated.log.gz");
  writeFileSync(gz, gzipSync(readFileSync(logfmt.path)));
  files.push({ name: "generated.log.gz", path: gz, open: logfmt.open });
  const sample = generate("jsonl", SAMPLE_SEED, SAMPLE_MB, "sample-outage.jsonl", [
    "--scenario",
    "outage",
  ]);
  return { files, sample: openFile(new Uint8Array(readFileSync(sample)), "jsonl", "ts") };
}

/** Collects what went wrong, per engine, and prints each as it happens. */
class Findings {
  readonly problems: string[] = [];
  checks = 0;
  constructor(readonly engine: string) {}
  same(what: string, expected: unknown, actual: unknown): void {
    this.checks++;
    const [e, a] = [JSON.stringify(expected), JSON.stringify(actual)];
    if (e === a) return;
    const problem = `${this.engine}: ${what}: expected ${e}, got ${a}`;
    this.problems.push(problem);
    console.log(`\n  DIFFERENT ${problem}`);
  }
}

/** Opens `paths` (one file, or several together) and waits until `rows` lines show. */
async function open(page: Page, paths: string[], rows: number): Promise<void> {
  await page.setInputFiles("input[type=file] >> nth=0", paths);
  await linesShown(page, rows);
}

async function linesShown(page: Page, rows: number): Promise<void> {
  const label = `Log lines, ${rows.toLocaleString("en-US")} in total`;
  // Attached, not visible: the File page may be showing.
  await page.locator(`[aria-label="${label}"]`).waitFor({ state: "attached", timeout: WAIT_MS });
}

/** The File page, once every kept field is read. */
async function fieldsRead(page: Page): Promise<void> {
  await page.getByRole("tab", { name: "File", exact: true }).click();
  await page.getByText("Still reading").waitFor({ state: "detached", timeout: WAIT_MS });
}

/** Runs `text` and returns the matches it reports. */
async function search(page: Page, text: string): Promise<number> {
  await page.getByRole("tab", { name: "Lines", exact: true }).click();
  const box = page.getByLabel("Search", { exact: true });
  await box.fill(text);
  await box.press("Enter");
  const status = page.locator("#search-status", { hasText: /^[\d,]+ match/ });
  await status.waitFor({ timeout: WAIT_MS });
  const words = (await status.textContent()) ?? "";
  return Number(words.replace(/ match.*/s, "").replace(/,/g, ""));
}

/** The row numbers of the first lines shown, counting from 0. */
async function firstRows(page: Page, count: number): Promise<number[]> {
  const viewport = page.locator('[aria-label^="Matching log lines"]');
  // Lines still being read show "…".
  const reading = viewport.getByText("…", { exact: true }).first();
  await reading.waitFor({ state: "detached", timeout: WAIT_MS });
  const numbers = await viewport.locator(":scope > div > span:nth-child(2)").allTextContents();
  return numbers
    .slice(0, count)
    .filter((n) => n.trim() !== "")
    .map((n) => Number(n.replace(/,/g, "")) - 1);
}

/** `field`'s values among every line, as the counts panel shows them. */
async function counts(page: Page, field: string): Promise<Record<string, number>> {
  await page.getByRole("tab", { name: "Lines", exact: true }).click();
  await page.getByTitle(`Count the values of ${field}`).first().click();
  const list = page.locator(`ul[aria-label="Most common values of ${field}"]`);
  await list.waitFor({ timeout: WAIT_MS });
  const labels = await list.locator("button").evaluateAll((buttons) =>
    buttons.map((b) => b.getAttribute("aria-label") ?? ""),
  );
  await page.getByLabel("Close counts").click();
  const out: Record<string, number> = {};
  for (const label of labels) {
    const m = /^(.*): ([\d,]+) lines/.exec(label);
    if (m) out[m[1]!] = Number(m[2]!.replace(/,/g, ""));
  }
  return out;
}

/** The baseline's count of `field`, as the panel names values. */
function expectedCounts(file: OpenFile, field: string): Record<string, number> {
  const counted = countValues(file, field, "");
  const out: Record<string, number> = {};
  for (const [text, n] of counted.texts) out[text] = n;
  for (const [value, n] of counted.numbers) out[String(value)] = n;
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

/** The File page's "Requests since the page loaded". */
async function requests(page: Page): Promise<number> {
  await page.getByRole("tab", { name: "File", exact: true }).click();
  const row = page.locator("div", { has: page.getByText("Requests since the page loaded") }).last();
  return Number(((await row.locator("dd").textContent()) ?? "").replace(/,/g, ""));
}

async function checkEngine(
  name: string,
  engine: BrowserType,
  files: TestFile[],
  sample: OpenFile,
): Promise<Findings> {
  const found = new Findings(name);
  // A profile of its own, as a person's browser has: WebKit refuses private
  // storage to a throwaway session, as Safari does in a private window.
  const profile = mkdtempSync(join(tmpdir(), `bytesift-${name}-`));
  const browser = await engine.launchPersistentContext(profile, {
    viewport: { width: 1440, height: 900 },
  });
  const page = browser.pages()[0] ?? (await browser.newPage());
  const errors: string[] = [];
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  page.on("pageerror", (e) => errors.push(e.message));
  try {
    await page.goto(URL_);

    process.stdout.write(`  ${name}: sample… `);
    await page.getByText("Open a sample outage").click();
    await linesShown(page, sample.records.length);
    const outage = "status == 502";
    found.same(`sample ${outage}`, searchRows(sample, outage)!.length, await search(page, outage));

    for (const file of files) {
      process.stdout.write(`${file.name}… `);
      await open(page, [file.path], file.open.records.length);
      await fieldsRead(page);
      const sorted = (r: Record<string, number>) =>
        Object.fromEntries(Object.entries(r).sort(([a], [b]) => a.localeCompare(b)));
      found.same(
        `${file.name} counts of ${COUNTED}`,
        expectedCounts(file.open, COUNTED),
        sorted(await counts(page, COUNTED)),
      );
      for (const text of SEARCHES) {
        const expected = searchRows(file.open, text)!;
        found.same(`${file.name} ${text}`, expected.length, await search(page, text));
        if (expected.length > 0) {
          const shown = Math.min(FIRST_ROWS, expected.length);
          found.same(
            `${file.name} ${text}, first rows`,
            expected.slice(0, shown),
            await firstRows(page, shown),
          );
        }
      }
    }

    process.stdout.write("merged… ");
    const [a, b] = [files[0]!, files[1]!];
    await open(page, [a.path, b.path], a.open.records.length + b.open.records.length);
    await fieldsRead(page);
    for (const text of SEARCHES) {
      const expected = searchRows(a.open, text)!.length + searchRows(b.open, text)!.length;
      found.same(`merged ${text}`, expected, await search(page, text));
    }

    process.stdout.write("remembered… ");
    await open(page, [a.path], a.open.records.length);
    await fieldsRead(page);
    await page.getByRole("button", { name: "Remember this file" }).click();
    await page.getByRole("button", { name: "Forget this file" }).waitFor({ timeout: WAIT_MS });
    await page.reload();
    await open(page, [a.path], a.open.records.length);
    await fieldsRead(page);
    found.same(
      "reopened from its saved index",
      true,
      await page.getByText("Opened from its saved index").isVisible(),
    );
    for (const text of SEARCHES) {
      found.same(`remembered ${text}`, searchRows(a.open, text)!.length, await search(page, text));
    }
    await page.getByRole("tab", { name: "File", exact: true }).click();
    await page.getByRole("button", { name: "Delete all" }).click();
    await page.getByText("Nothing is stored in this browser.").waitFor({ timeout: WAIT_MS });

    found.same("network requests", 0, await requests(page));
    found.same("errors logged", [], errors);
    console.log("done.");
  } finally {
    await browser.close();
    rmSync(profile, { recursive: true, force: true });
  }
  return found;
}

/** Serves the built site with `vite preview`, as `npm run preview` does. */
async function preview(): Promise<() => void> {
  const server = spawn("npx", ["vite", "preview", "--port", String(PORT), "--strictPort"], {
    stdio: "ignore",
    shell: process.platform === "win32",
  });
  for (let tries = 0; tries < 100; tries++) {
    try {
      if ((await fetch(URL_)).ok) return () => server.kill();
    } catch {
      // Not listening yet.
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  server.kill();
  throw new Error(`The preview server didn't start on port ${PORT}. Run \`npm run build\` first.`);
}

async function main(): Promise<void> {
  console.log("Building the sample generator…");
  execFileSync("cargo", ["build", "--release", "-q", "-p", "bytesift-gen"], {
    cwd: ROOT,
    stdio: "inherit",
  });
  console.log("Making the test files and the baseline's answers…");
  const { files, sample } = makeFiles();
  const only = process.argv[2] ?? "";
  const engines = (
    [
      ["chromium", chromium],
      ["firefox", firefox],
      ["webkit", webkit],
    ] as const
  ).filter(([name]) => name.includes(only));
  const stop = await preview();
  const results: Findings[] = [];
  try {
    for (const [name, engine] of engines) {
      const started = performance.now();
      const found = await checkEngine(name, engine, files, sample);
      results.push(found);
      const secs = ((performance.now() - started) / 1000).toFixed(0);
      const agreed = found.checks - found.problems.length;
      console.log(`  ${name}: ${agreed} of ${found.checks} agree (${secs} s)`);
    }
  } finally {
    stop();
  }
  const failed = results.reduce((sum, r) => sum + r.problems.length, 0);
  if (failed > 0) {
    console.log(`\n${failed} answers differ from the baseline.`);
    process.exit(1);
  }
  const names = results.map((r) => r.engine).join(", ");
  console.log(`\nEvery answer in ${names} agrees with the baseline.`);
}

await main();
