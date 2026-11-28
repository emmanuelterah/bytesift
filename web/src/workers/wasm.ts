import init from "../wasm/pkg/bytesift_wasm.js";

/** Where the build puts the compiled engine. */
const ENGINE_URL = new URL("../wasm/pkg/bytesift_wasm_bg.wasm", import.meta.url);

/**
 * Downloads and compiles the engine. The coordinator does this once and hands
 * the result to every shard, so the engine is compiled once, not once per shard.
 * Rejects if the file cannot be fetched or is not valid WebAssembly.
 */
export async function compileEngine(): Promise<WebAssembly.Module> {
  const response = await fetch(ENGINE_URL);
  if (!response.ok) {
    throw new Error(`Could not load the engine (HTTP ${response.status}).`);
  }
  // Streaming compilation needs the server to label the file application/wasm.
  // Some static hosts don't, so fall back to compiling from the downloaded bytes.
  if (response.headers.get("Content-Type")?.startsWith("application/wasm")) {
    return WebAssembly.compileStreaming(response);
  }
  return WebAssembly.compile(await response.arrayBuffer());
}

/**
 * Starts the engine in the current worker from an already compiled `module`.
 * Resolves to the engine's exports. After this, its functions can be called.
 */
export async function startEngine(module: WebAssembly.Module) {
  return init({ module_or_path: module });
}
