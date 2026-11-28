import init from "../wasm/pkg/bytesift_wasm.js";

/**
 * Compile the WASM module once. The coordinator compiles it and posts the
 * compiled `WebAssembly.Module` to every shard, so N shards pay for one
 * compile, not N.
 */
export async function compileModule(): Promise<WebAssembly.Module> {
  const url = new URL("../wasm/pkg/bytesift_wasm_bg.wasm", import.meta.url);
  try {
    return await WebAssembly.compileStreaming(fetch(url));
  } catch {
    // Some static hosts serve .wasm without `application/wasm`.
    const bytes = await (await fetch(url)).arrayBuffer();
    return WebAssembly.compile(bytes);
  }
}

/** Instantiate the bindings in this worker from an already compiled module. */
export async function instantiate(module: WebAssembly.Module) {
  const exports = await init({ module_or_path: module });
  return exports;
}
