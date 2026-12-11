/**
 * The TypeScript baseline: a plain, independent version of bytesift's
 * searching, written from the rules in the architecture doc rather than
 * from the Rust code. bytesift must give the same answers; the gate script
 * `web/scripts/check-baseline.ts` checks that on every test file.
 *
 * It reads every record and keeps every field it has read, trading memory
 * for simplicity. It isn't meant to be fast.
 */

import { lossy } from "./bytes";
import { compile, locate, number, type FileInfo, type Record_ } from "./evaluate";
import { readFields, valueText, type Format } from "./fields";
import { parseSearch, SearchMistake } from "./query";
import { splitRecords } from "./records";

export { SearchMistake } from "./query";
export type { Format } from "./fields";

/** A file read into records, ready to search many times. */
export interface OpenFile {
  info: FileInfo;
  records: Record_[];
}

/** Splits `bytes` into records; for CSV, the first is the header. */
export function openFile(bytes: Uint8Array, format: Format, timestamp: string | null): OpenFile {
  const spans = splitRecords(bytes, format === "csv");
  let header: string[] | null = null;
  if (format === "csv") {
    const first = spans.shift();
    const names = first ? readFields(bytes.subarray(first[0], first[1]), "csv") : [];
    header = names.map((f) => lossy(valueText(f)));
  }
  const records = spans.map(([start, end]) => ({ bytes: bytes.subarray(start, end) }));
  return { info: { format, header, timestamp }, records };
}

/**
 * The rows (counting records from 0) that `search` matches, in order, or
 * `null` for a blank search. Throws `SearchMistake` if it can't be read.
 */
export function searchRows(file: OpenFile, search: string): number[] | null {
  const tree = parseSearch(search);
  if (tree === null) return null;
  const matches = compile(tree, file.info);
  const rows: number[] = [];
  file.records.forEach((record, row) => {
    if (matches(record)) rows.push(row);
  });
  return rows;
}

/** A field's values counted among some rows. */
export interface Counted {
  /** Rows counted. */
  rows: number;
  /** Rows without the field. */
  missing: number;
  /** Values that don't read as numbers, by decoded text. */
  texts: Map<string, number>;
  /** Values that read as numbers; 0 and -0 are one value. */
  numbers: Map<number, number>;
}

/**
 * Counts the values of `field`, named as in a search, among the rows
 * `search` matches (every row if it is blank). Values that read as the same
 * number are one value; others are grouped by their decoded text. Throws
 * `SearchMistake` if `field` isn't one field name or `search` can't be read.
 */
export function countValues(file: OpenFile, field: string, search: string): Counted {
  const tree = parseSearch(`${field} EXISTS`);
  if (tree?.type !== "test" || tree.check.type !== "exists") {
    throw new SearchMistake("not one field");
  }
  const find = locate(tree.field, file.info);
  const rows = searchRows(file, search) ?? file.records.map((_, row) => row);
  const counted: Counted = { rows: rows.length, missing: 0, texts: new Map(), numbers: new Map() };
  for (const row of rows) {
    const found = find(file.records[row]!);
    if (found === null) {
      counted.missing++;
      continue;
    }
    const bytes = valueText(found);
    const n = number(bytes);
    if (n !== null) {
      // A Map already treats 0 and -0 as the same key.
      counted.numbers.set(n, (counted.numbers.get(n) ?? 0) + 1);
    } else {
      const text = lossy(bytes);
      counted.texts.set(text, (counted.texts.get(text) ?? 0) + 1);
    }
  }
  return counted;
}
