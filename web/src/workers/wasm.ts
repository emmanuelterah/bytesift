import init from "../wasm/pkg/bytesift_wasm.js";

const ENGINE_URL = new URL("../wasm/pkg/bytesift_wasm_bg.wasm", import.meta.url);

/**
 * Downloads and compiles the engine. The coordinator does this once and shares
 * the module with every shard.
 */
export async function compileEngine(): Promise<WebAssembly.Module> {
  const response = await fetch(ENGINE_URL);
  if (!response.ok) {
    throw new Error(`Could not load the engine (HTTP ${response.status}).`);
  }
  // Streaming needs the application/wasm type, which some static hosts omit.
  if (response.headers.get("Content-Type")?.startsWith("application/wasm")) {
    return WebAssembly.compileStreaming(response);
  }
  return WebAssembly.compile(await response.arrayBuffer());
}

/** Starts the engine in this worker and resolves to its exports. */
export async function startEngine(module: WebAssembly.Module) {
  return init({ module_or_path: module });
}
