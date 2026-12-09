/**
 * angular.json copies these three files from node_modules/@electric-sql/pglite/dist to /pglite/0.6.1/. That output
 * path and PGLITE_VERSION must be edited together on an upgrade (a test checks they match).
 */
export const PGLITE_VERSION = '0.6.1';
export const PGLITE_BASE = `/pglite/${PGLITE_VERSION}/`;

export interface PgliteAssets {
  pgliteWasmModule: WebAssembly.Module;
  initdbWasmModule: WebAssembly.Module;
  fsBundle: Blob;
}

/** Fetches and compiles PGlite's wasm and data bundle, to be passed explicitly to PGlite.create(). */
export async function loadPgliteAssets(base = PGLITE_BASE): Promise<PgliteAssets> {
  const [pgliteWasmModule, initdbWasmModule, fsBundle] = await Promise.all([
    compileWasm(`${base}pglite.wasm`),
    compileWasm(`${base}initdb.wasm`),
    fetchOk(`${base}pglite.data`).then((r) => r.blob()),
  ]);
  return { pgliteWasmModule, initdbWasmModule, fsBundle };
}

async function fetchOk(url: string): Promise<Response> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not load PGlite asset ${url}: HTTP ${res.status}`);
  return res;
}

async function compileWasm(url: string): Promise<WebAssembly.Module> {
  const res = await fetchOk(url);
  // compileStreaming requires Content-Type application/wasm; compile from a buffer if a server sends anything else.
  const type = res.headers.get('content-type')?.split(';')[0].trim();
  if (type === 'application/wasm') return WebAssembly.compileStreaming(res);
  return WebAssembly.compile(await res.arrayBuffer());
}
