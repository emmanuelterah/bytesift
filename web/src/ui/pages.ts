import { createSignal } from "solid-js";

/** The pages of an open file. */
export type Page = "lines" | "timeline" | "file";

/** In the order they appear, with their names. */
export const PAGES: { id: Page; name: string }[] = [
  { id: "lines", name: "Lines" },
  { id: "timeline", name: "Timeline" },
  { id: "file", name: "File" },
];

/** The page named in the address's hash, such as `#timeline`; Lines otherwise. */
function fromHash(): Page {
  const id = location.hash.slice(1);
  return PAGES.some((p) => p.id === id) ? (id as Page) : "lines";
}

const [page, setPageSignal] = createSignal<Page>(fromHash());

// The hash keeps the browser's Back and Forward working between pages. Changing
// it never loads anything, so the page stays offline.
window.addEventListener("hashchange", () => setPageSignal(fromHash()));

/** Shows `next`, as a step the browser's Back button can undo. */
export function showPage(next: Page): void {
  if (next === page()) return;
  setPageSignal(next);
  location.hash = next === "lines" ? "" : next;
}

export { page };
