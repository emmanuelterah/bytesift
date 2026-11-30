import { createSignal } from "solid-js";

/** The two appearances: porcelain (light) and graphite (dark). */
export type Appearance = "light" | "dark";

/** Remembered in this browser only; nothing about it leaves the page. */
const STORAGE_KEY = "bytesift.appearance";

/** The saved choice; on a first visit, whichever of the two the system prefers. */
function initial(): Appearance {
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    if (value === "light" || value === "dark") return value;
  } catch {
    // Storage can be blocked by the browser's settings; start from the system's preference.
  }
  return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

const [appearance, setAppearanceSignal] = createSignal<Appearance>(initial());

/** Sets `data-theme` on <html>, which the tokens in index.css follow. */
function apply(choice: Appearance): void {
  document.documentElement.dataset.theme = choice;
}

apply(appearance());

/** Uses `choice` from now on, and remembers it in this browser if storage allows. */
export function setAppearance(choice: Appearance): void {
  setAppearanceSignal(choice);
  apply(choice);
  try {
    localStorage.setItem(STORAGE_KEY, choice);
  } catch {
    // Not remembered: the choice still holds until the page is closed.
  }
}

export { appearance };
