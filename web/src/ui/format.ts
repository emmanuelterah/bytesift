/** Formats a byte count for people, like "512 B", "4.20 MB" or "1.5 GB". */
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

/** Formats a whole number with thousands separators, like "1,234,567". */
export const count = (n: number): string => n.toLocaleString("en-US");
