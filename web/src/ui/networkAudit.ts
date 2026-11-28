/**
 * Counts network activity that could carry data off the page, so the stats bar
 * can show the privacy promise live. Anyone can confirm the same count in the
 * browser's developer tools.
 *
 * Counted from the moment the page finishes loading: every fetch, XHR or beacon
 * call to any address, and every request of any kind to another site. Not
 * counted: the app loading its own script and engine files, which happens after
 * load and carries no log data.
 *
 * Requests made inside workers don't show up here, because each worker keeps its
 * own record of requests. The page's security policy is what blocks those.
 */
import { createSignal } from "solid-js";

/** Request types that can send data out. */
const CAN_SEND_DATA = new Set(["fetch", "xmlhttprequest", "beacon"]);

const [requestsSinceLoad, setRequestsSinceLoad] = createSignal(0);

let counting = false;
if (document.readyState === "complete") counting = true;
else window.addEventListener("load", () => (counting = true), { once: true });

/** Returns true if `entry` is a request that could carry data off the page. */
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
  // Browsers without resource timing can't count. The counter stays at 0, and the
  // security policy still blocks outgoing requests.
}

/** Signal: requests since load that could carry data off the page. */
export { requestsSinceLoad };
