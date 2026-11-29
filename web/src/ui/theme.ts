import { createSignal } from "solid-js";

/** Which appearance to use: the system's, or one chosen here. */
export type Appearance = "system" | "light" | "dark";

/** Remembered in this browser only; nothing about it leaves the page. */
const STORAGE_KEY = "bytesift.appearance";

/** The saved choice, or "system" if there is none or storage is unavailable. */
function saved(): Appearance {
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    return value === "light" || value === "dark" ? value : "system";
  } catch {
    // Storage can be blocked by the browser's settings; the system's appearance is used.
    return "system";
  }
}

const [appearance, setAppearanceSignal] = createSignal<Appearance>(saved());

/** Sets `data-theme` on <html>, which the tokens in index.css follow. */
function apply(choice: Appearance): void {
  const root = document.documentElement;
  if (choice === "system") delete root.dataset.theme;
  else root.dataset.theme = choice;
}

apply(appearance());

/** Uses `choice` from now on, and remembers it in this browser if storage allows. */
export function setAppearance(choice: Appearance): void {
  setAppearanceSignal(choice);
  apply(choice);
  try {
    if (choice === "system") localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, choice);
  } catch {
    // Not remembered: the choice still holds until the page is closed.
  }
}

export { appearance };
