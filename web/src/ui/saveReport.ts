/** Saving measurement reports, shared by the speed test and the scroll test. */

/** For file names. Edge and Chrome also say Safari, so order matters. */
export function browserName(userAgent: string): string {
  if (/Firefox\//.test(userAgent)) return "firefox";
  if (/Edg\//.test(userAgent)) return "edge";
  if (/Chrome\//.test(userAgent)) return "chrome";
  if (/Safari\//.test(userAgent)) return "safari";
  return "other";
}

/**
 * Saves `report` as `<kind>-<browser>-<date>.json` through the browser's
 * download, never the network. `recordedAt` is an ISO time.
 */
export function saveReport(
  kind: string,
  report: { recordedAt: string; environment: { userAgent: string } },
): void {
  const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  const browser = browserName(report.environment.userAgent);
  link.download = `${kind}-${browser}-${report.recordedAt.slice(0, 10)}.json`;
  link.click();
  // Let the download start before the address is released.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
