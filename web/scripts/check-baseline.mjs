// Bundles the gate script with esbuild, which Vite already brings, so Node
// can run its TypeScript and the baseline it imports, then runs it.
import { build } from "esbuild";

const outfile = "node_modules/.tmp/check-baseline.mjs";
await build({
  entryPoints: ["scripts/check-baseline.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile,
  logLevel: "warning",
});
await import(new URL(`../${outfile}`, import.meta.url).href);
