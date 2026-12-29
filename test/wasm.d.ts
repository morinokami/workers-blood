/** Wrangler compiles these. */
declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}

/** `workers-blood build` writes these, which didn't happen yet in a fresh checkout. */
declare module "*/build/index.js" {
  const worker: any;
  export default worker;
}
