/**
 * Builds the engine for the browser with wasm-pack and puts the result in
 * web/src/wasm/pkg. Pass --dev for a faster, unoptimised build.
 * Works the same on Windows, macOS and Linux. Exits with wasm-pack's exit code.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const crate = fileURLToPath(new URL("../../crates/bytesift-wasm", import.meta.url));
const outDir = fileURLToPath(new URL("../src/wasm/pkg", import.meta.url));
const profile = process.argv.includes("--dev") ? "--dev" : "--release";
const args = ["build", crate, profile, "--target", "web", "--out-dir", outDir, "--no-pack"];

// No shell: arguments go straight to wasm-pack, so paths are never re-parsed.
// On Windows, Node finds wasm-pack.exe without one.
const result = spawnSync("wasm-pack", args, { stdio: "inherit" });
if (result.error) {
  console.error(`Could not run wasm-pack: ${result.error.message}`);
  console.error("Install it with: cargo install wasm-pack");
  process.exit(1);
}
process.exit(result.status ?? 1);
