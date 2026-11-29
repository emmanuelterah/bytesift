import type { Format } from "../protocol/messages";

/** Like "512 B", "4.20 MB" or "1.5 GB". */
export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = n;
  let unit = -1;
  do {
    value /= 1024;
    unit++;
  } while (value >= 1024 && unit < units.length - 1);
  return `${value.toFixed(value < 10 ? 2 : value < 100 ? 1 : 0)} ${units[unit]}`;
}

/** One formatter, made once: `toLocaleString` builds a new one on every call. */
const GROUPED = new Intl.NumberFormat("en-US");

/** Like "1,234,567". */
export const count = (n: number): string => GROUPED.format(n);

/** Shows each line break as " ↵ ", since every row is one line tall. */
export const oneLine = (text: string): string => text.replace(/\r?\n/g, " ↵ ");

/** The formats, as people name them. */
export const FORMAT_NAMES: Record<Format, string> = {
  jsonl: "JSON lines",
  logfmt: "logfmt",
  csv: "CSV",
  text: "plain text",
};
