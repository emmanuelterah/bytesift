/**
 * Splitting a file into records: one per line, or for CSV, one per line
 * outside quoted values. Lines that are empty, or only carriage returns,
 * aren't records, and one carriage return before a line break is dropped.
 */

/** A record's place in the file: `[start, end)`. */
export type Span = [number, number];

/** Every record of `bytes`, in order. */
export function splitRecords(bytes: Uint8Array, csv: boolean): Span[] {
  const spans: Span[] = [];
  let start = 0;
  let quoted = false;
  const take = (end: number) => {
    let blank = true;
    for (let i = start; i < end; i++) {
      if (bytes[i] !== 0x0d) {
        blank = false;
        break;
      }
    }
    if (blank) return;
    spans.push([start, end > start && bytes[end - 1] === 0x0d ? end - 1 : end]);
  };
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (csv && b === 0x22) {
      quoted = !quoted;
    } else if (b === 0x0a && !quoted) {
      take(i);
      start = i + 1;
    }
  }
  take(bytes.length);
  return spans;
}
