import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import solid from "vite-plugin-solid";
import tailwindcss from "@tailwindcss/vite";

/**
 * The zero-trust Content Security Policy. Injected only into production
 * builds: Vite's dev server injects inline styles for HMR, which this policy
 * (correctly) blocks. `connect-src 'self'` exists only to fetch our own .wasm.
 */
const CSP = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self'",
  "connect-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

/** Adds the policy as a meta tag to built pages. */
function cspMeta(): Plugin {
  return {
    name: "bytesift-csp",
    apply: "build",
    transformIndexHtml: (html) =>
      html.replace(
        "<head>",
        `<head>\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`,
      ),
  };
}

/**
 * Short commit of the build, or "unknown" outside a git checkout. Speed-test
 * results record it, so each names its code version.
 */
function gitCommit(): string {
  try {
    // Fixed command, no shell: nothing from outside can change it.
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    // No git, or not a checkout (such as a downloaded source archive).
    return "unknown";
  }
}

export default defineConfig({
  // Relative paths, so the built site works from any folder of any host, such
  // as https://<user>.github.io/bytesift/.
  base: "./",
  plugins: [solid(), tailwindcss(), cspMeta()],
  define: { __BYTESIFT_COMMIT__: JSON.stringify(gitCommit()) },
  worker: { format: "es" },
  build: {
    target: "es2022",
    rollupOptions: {
      input: {
        app: fileURLToPath(new URL("./index.html", import.meta.url)),
        speedTest: fileURLToPath(new URL("./bench.html", import.meta.url)),
      },
    },
  },
});
