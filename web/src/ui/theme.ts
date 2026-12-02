import { createSignal } from "solid-js";

/** The two appearances: porcelain (light) and graphite (dark). */
export type Appearance = "light" | "dark";

/** Remembered in this browser only; nothing about it leaves the page. */
const STORAGE_KEY = "bytesift.appearance";

const query = matchMedia("(prefers-color-scheme: dark)");
const fromQuery = (): Appearance => (query.matches ? "dark" : "light");

/** A choice saved earlier in this browser, or null to follow the system. */
function saved(): Appearance | null {
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    if (value === "light" || value === "dark") return value;
  } catch {
    // Storage can be blocked by the browser's settings; follow the system.
  }
  return null;
}

const [system, setSystem] = createSignal<Appearance>(fromQuery());
const [override, setOverride] = createSignal<Appearance | null>(saved());

/** The appearance in use: the choice made here, or else the system's. */
export const appearance = (): Appearance => override() ?? system();

/** Whether the appearance follows the system, because no other choice was made here. */
export const followsSystem = (): boolean => override() === null;

/**
 * Sets `data-theme` on <html> only for a choice made here. Without one the
 * attribute is removed, so the stylesheet's media query follows the system.
 */
function apply(): void {
  const choice = override();
  if (choice) document.documentElement.dataset.theme = choice;
  else delete document.documentElement.dataset.theme;
}

apply();

// Until someone chooses, the system decides, including when it switches at sunset.
query.addEventListener("change", () => setSystem(fromQuery()));

/**
 * Uses `choice` from now on. Choosing the appearance the system is already
 * using clears the choice, so the app follows the system again.
 */
export function setAppearance(choice: Appearance): void {
  const next = choice === system() ? null : choice;
  setOverride(next);
  apply();
  try {
    if (next) localStorage.setItem(STORAGE_KEY, next);
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Not remembered: the choice still holds until the page is closed.
  }
}
