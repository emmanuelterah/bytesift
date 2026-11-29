import { createSignal } from "solid-js";

/** What the log view lets a measurement drive and observe. */
export interface ScrollControl {
  /** Moves the view so `row` is at the top, within bounds. */
  scrollTo(row: number): void;
  topRow(): number;
  totalRows(): number;
  /** Rows that fit on screen. */
  visibleRows(): number;
  /** Rows on screen still waiting for their text. */
  waiting(): number;
}

const [control, setControl] = createSignal<ScrollControl | null>(null);

/** The log view on screen, if one is. */
export const scrollControl = control;

/** Called by the log view as it appears and disappears. */
export const registerScrollControl = setControl;
