// Bundles the browser check with esbuild, which Vite already brings, so Node
// can run its TypeScript and the baseline it imports, then runs it.
import { build } from "esbuild";

const outfile = "node_modules/.tmp/check-browsers.mjs";
await build({
  entryPoints: ["scripts/check-browsers.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile,
  packages: "external",
  logLevel: "warning",
});
await import(new URL(`../${outfile}`, import.meta.url).href);
