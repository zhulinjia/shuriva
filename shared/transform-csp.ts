/** Applied to the worker response itself. The host supplies the verified Wasm bytes. */
export const transformWorkerPolicy = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'none'; connect-src 'none'"
