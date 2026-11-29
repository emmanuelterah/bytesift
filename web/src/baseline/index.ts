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
import { compile, type FileInfo, type Record_ } from "./evaluate";
import { readFields, valueText, type Format } from "./fields";
import { parseSearch } from "./query";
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
