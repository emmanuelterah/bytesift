import { createSignal } from "solid-js";

/**
 * Counts network activity that could carry data out of the page, so the HUD
 * can show the zero-trust claim live (and users can confirm it in DevTools).
 *
 * Counted, from the moment the page finished loading:
 * - any fetch(), XMLHttpRequest or sendBeacon call, to any origin
 * - any request at all to another origin
 *
 * Not counted: the app lazily loading its own same-origin script and wasm
 * files (worker scripts start after the load event). Those carry no log data.
 *
 * Limits, stated plainly: requests made inside workers live on the workers'
 * own performance timelines and are not seen here. The CSP
 * (connect-src 'self', no third-party anything) is what blocks those, and the
 * only network call any worker makes is fetching our own .wasm at startup.
 */
const [requestsSinceLoad, setRequests] = createSignal(0);

const DATA_CAPABLE = new Set(["fetch", "xmlhttprequest", "beacon"]);
let armed = false;
const arm = () => (armed = true);
if (document.readyState === "complete") arm();
else window.addEventListener("load", arm, { once: true });

try {
  new PerformanceObserver((list) => {
    if (!armed) return;
    const n = list.getEntries().filter((e) => {
      const r = e as PerformanceResourceTiming;
      if (r.name.startsWith("blob:") || r.name.startsWith("data:")) return false;
      const crossOrigin = new URL(r.name, location.href).origin !== location.origin;
      return crossOrigin || DATA_CAPABLE.has(r.initiatorType);
    }).length;
    if (n) setRequests((c) => c + n);
  }).observe({ type: "resource", buffered: false });
} catch {
  /* PerformanceObserver unsupported: leave at 0 */
}

export { requestsSinceLoad };
