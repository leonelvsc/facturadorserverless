// @vitest-environment node
/// <reference types="node" />
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { PGLITE_BASE, PGLITE_VERSION, loadPgliteAssets } from './pglite-assets';

const DIST = join(process.cwd(), 'node_modules/@electric-sql/pglite/dist');

/** Serves node_modules/@electric-sql/pglite/dist the way Hosting serves /pglite/0.6.1/. */
function serveDist(contentType: (name: string) => string) {
  const requested: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    requested.push(url);
    if (!url.startsWith(PGLITE_BASE)) return new Response('not found', { status: 404 });
    const name = url.slice(PGLITE_BASE.length);
    const bytes = await readFile(join(DIST, name));
    return new Response(bytes, { headers: { 'content-type': contentType(name) } });
  });
  return requested;
}

describe('pglite assets', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('pins the version of the installed package', async () => {
    const pkg = JSON.parse(await readFile(join(DIST, '..', 'package.json'), 'utf8')) as { version: string };
    expect(PGLITE_VERSION).toBe('0.6.1');
    expect(pkg.version).toBe(PGLITE_VERSION);
    expect(PGLITE_BASE).toBe('/pglite/0.6.1/');
  });

  it('M13: angular.json copies the assets to the same versioned path the app loads them from', async () => {
    const angular = JSON.parse(await readFile(join(process.cwd(), 'angular.json'), 'utf8')) as {
      projects: Record<string, { architect: { build: { options: { assets: (string | { input?: string; output?: string })[] } } } }>;
    };
    const assets = Object.values(angular.projects).flatMap((p) => p.architect.build.options.assets);
    const pglite = assets.find((a) => typeof a === 'object' && a.input === 'node_modules/@electric-sql/pglite/dist');
    expect(typeof pglite === 'object' && pglite.output).toBe(`pglite/${PGLITE_VERSION}`);
  });

  it('fetches the three assets from the versioned base and boots PGlite with them', async () => {
    const requested = serveDist((n) => (n.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream'));
    const assets = await loadPgliteAssets();
    expect([...requested].sort()).toEqual([
      '/pglite/0.6.1/initdb.wasm',
      '/pglite/0.6.1/pglite.data',
      '/pglite/0.6.1/pglite.wasm',
    ]);
    expect(assets.pgliteWasmModule).toBeInstanceOf(WebAssembly.Module);
    expect(assets.initdbWasmModule).toBeInstanceOf(WebAssembly.Module);
    expect(assets.fsBundle.size).toBeGreaterThan(0);

    const pg = await PGlite.create({ ...assets });
    expect((await pg.query('select 1 as one')).rows).toEqual([{ one: 1 }]);
    await pg.close();
  });

  it('still compiles the wasm when the server sends the wrong content type', async () => {
    serveDist(() => 'application/octet-stream');
    const assets = await loadPgliteAssets();
    expect(assets.pgliteWasmModule).toBeInstanceOf(WebAssembly.Module);
  });

  it('fails loudly when an asset is missing', async () => {
    serveDist(() => 'application/wasm');
    await expect(loadPgliteAssets('/elsewhere/')).rejects.toThrow(/404/);
  });
});
