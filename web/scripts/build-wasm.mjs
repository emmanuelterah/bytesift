/**
 * Builds the engine into web/src/wasm/pkg with wasm-pack, on any OS. `--dev`
 * builds faster, unoptimised. Exits with wasm-pack's exit code.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const crate = fileURLToPath(new URL("../../crates/bytesift-wasm", import.meta.url));
const outDir = fileURLToPath(new URL("../src/wasm/pkg", import.meta.url));
const profile = process.argv.includes("--dev") ? "--dev" : "--release";
const args = ["build", crate, profile, "--target", "web", "--out-dir", outDir, "--no-pack"];

// No shell, so paths are never re-parsed; Node finds wasm-pack.exe on Windows.
const result = spawnSync("wasm-pack", args, { stdio: "inherit" });
if (result.error) {
  console.error(`Could not run wasm-pack: ${result.error.message}`);
  console.error("Install it with: cargo install wasm-pack");
  process.exit(1);
}
process.exit(result.status ?? 1);
