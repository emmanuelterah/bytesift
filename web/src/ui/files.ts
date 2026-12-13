import { engine } from "../engine";
import type { Placement } from "../protocol/messages";

/** Each file's colour, in turn; written out whole so the stylesheet keeps them. */
const FILE_COLOURS = ["bg-file-1", "bg-file-2", "bg-file-3", "bg-file-4", "bg-file-5"] as const;

/** The background class for file `file`'s colour; colours repeat after five. */
export function fileColour(file: number): string {
  return FILE_COLOURS[file % FILE_COLOURS.length]!;
}

/** Whether several files are open as one list. */
export function severalFiles(): boolean {
  return (engine.info()?.files.length ?? 0) > 1;
}

/** File `file`'s name, with several files open. */
export function fileName(file: number | undefined): string {
  return file === undefined ? "" : (engine.info()?.files[file]?.name ?? "");
}

/** Where a file's lines went, in a few words. */
export function placementWords(placement: Placement): string {
  switch (placement.kind) {
    case "merged":
      return "In time order";
    case "no-timestamp":
      return "After the others: no timestamp field";
    case "no-times":
      return "After the others: no times could be read";
    case "out-of-order": {
      const share = (100 * placement.backward) / Math.max(placement.timed, 1);
      return `After the others: ${share.toFixed(1)}% of lines go back in time`;
    }
  }
}
