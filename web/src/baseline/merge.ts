/**
 * The baseline's merge of several files by time, from the rule in the
 * architecture doc (§5.5), written without looking at the engine's way of
 * doing it:
 *
 * - A line's time is its timestamp field's value read as a time. A line
 *   without one takes the time of the line before it in its file; lines
 *   before the file's first time take that first time.
 * - A file is merged if some line has a time and at most 1 in 100 timed lines
 *   are earlier than the last time before them. Otherwise it goes after.
 * - Merged files: repeatedly take the next line of the file whose next line
 *   has the earliest time, the first file on a tie. Then each other file,
 *   whole, in the order given.
 */

import { locate } from "./evaluate";
import { valueText } from "./fields";
import type { OpenFile } from "./index";
import { parseSearch } from "./query";
import { parseTimestamp } from "./time";

/** Where a file's lines go. */
export type Placement = "merged" | "no-timestamp" | "no-times" | "out-of-order";

/** Each line's time in `file`, or null; all null without a timestamp field. */
function lineTimes(file: OpenFile): (number | null)[] {
  const name = file.info.timestamp;
  if (name === null) return file.records.map(() => null);
  const tree = parseSearch(`${name} EXISTS`);
  if (tree?.type !== "test") throw new Error(`Can't read the timestamp field name ${name}.`);
  const find = locate(tree.field, file.info);
  return file.records.map((record) => {
    const field = find(record);
    return field === null ? null : parseTimestamp(valueText(field));
  });
}

/** Where each file goes, and for each place in the order, its file. */
export function mergeFiles(files: OpenFile[]): { placements: Placement[]; order: number[] } {
  const placements: Placement[] = [];
  const effective: number[][] = [];
  for (const file of files) {
    const times = lineTimes(file);
    const timed = times.filter((t): t is number => t !== null);
    let backward = 0;
    for (let i = 1; i < timed.length; i++) if (timed[i]! < timed[i - 1]!) backward++;
    placements.push(
      file.info.timestamp === null
        ? "no-timestamp"
        : timed.length === 0
          ? "no-times"
          : backward * 100 > timed.length
            ? "out-of-order"
            : "merged",
    );
    let carried = timed[0] ?? 0;
    effective.push(times.map((t) => (carried = t ?? carried)));
  }

  const order: number[] = [];
  const next = files.map(() => 0);
  for (;;) {
    let pick = -1;
    for (let f = 0; f < files.length; f++) {
      if (placements[f] !== "merged" || next[f]! >= files[f]!.records.length) continue;
      if (pick < 0 || effective[f]![next[f]!]! < effective[pick]![next[pick]!]!) pick = f;
    }
    if (pick < 0) break;
    order.push(pick);
    next[pick]!++;
  }
  files.forEach((file, f) => {
    if (placements[f] !== "merged") for (let i = 0; i < file.records.length; i++) order.push(f);
  });
  return { placements, order };
}
