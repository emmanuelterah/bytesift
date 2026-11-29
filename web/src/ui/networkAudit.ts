/**
 * Counts requests that could carry data off the page, so the stats bar shows
 * the privacy promise live (and anyone can check it in developer tools).
 *
 * From page load on: every fetch, XHR or beacon, and any request to another
 * site. The app's own script and engine files carry no log data and aren't
 * counted. Worker requests don't appear here; the security policy blocks them.
 */
import { createSignal } from "solid-js";

const CAN_SEND_DATA = new Set(["fetch", "xmlhttprequest", "beacon"]);

const [requestsSinceLoad, setRequestsSinceLoad] = createSignal(0);

let counting = false;
if (document.readyState === "complete") counting = true;
else window.addEventListener("load", () => (counting = true), { once: true });

/** blob: and data: URLs never leave the page. */
function couldSendData(entry: PerformanceResourceTiming): boolean {
  if (entry.name.startsWith("blob:") || entry.name.startsWith("data:")) return false;
  const toAnotherSite = new URL(entry.name, location.href).origin !== location.origin;
  return toAnotherSite || CAN_SEND_DATA.has(entry.initiatorType);
}

try {
  new PerformanceObserver((list) => {
    if (!counting) return;
    const found = list
      .getEntries()
      .filter((e) => couldSendData(e as PerformanceResourceTiming)).length;
    if (found > 0) setRequestsSinceLoad((n) => n + found);
  }).observe({ type: "resource", buffered: false });
} catch {
  // No resource timing: the count stays 0, and the policy still blocks requests.
}

export { requestsSinceLoad };
