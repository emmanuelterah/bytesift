/** Lets the log view put the cursor in the search box, for the / key. */
let focus: (() => void) | null = null;

/** Called by the search box as it appears. */
export function registerSearchFocus(f: (() => void) | null): void {
  focus = f;
}

/** Puts the cursor in the search box, if one is on screen. */
export function focusSearch(): void {
  focus?.();
}
