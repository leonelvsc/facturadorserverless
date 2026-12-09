// Static server for dist/facturador/browser with SPA fallback and the headers of firebase.json.
// Usage: npm run serve:dist -- 4300
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dist = join(root, 'dist/facturador/browser');
const port = Number(process.argv[2] ?? 4300);

const firebase = JSON.parse(await readFile(join(root, 'firebase.json'), 'utf8'));
const globalHeaders = Object.fromEntries(
  firebase.hosting.headers.find((h) => h.source === '**').headers.map((h) => [h.key, h.value]),
);

/** The hosting glob syntax firebase.json uses (`**`, `*`, `@(a|b)`) as a RegExp over the request path. */
function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      re += '.*';
      i++;
      if (glob[i + 1] === '/') i++; // "**/" also matches no directory at all
    } else if (c === '*') re += '[^/]*';
    else if (c === '@' && glob[i + 1] === '(') {
      const end = glob.indexOf(')', i);
      re += `(${glob.slice(i + 2, end).split('|').map((a) => a.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('|')})`;
      i = end;
    } else re += c.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^/?${re.replace(/^\//, '')}$`);
}

/** Every header rule of firebase.json, in order; a later rule overrides an earlier one, as on Firebase Hosting. */
const headerRules = firebase.hosting.headers.map((h) => ({
  test: h.regex ? new RegExp(h.regex) : globToRegExp(h.source),
  headers: Object.fromEntries(h.headers.map((x) => [x.key, x.value])),
}));

function headersFor(pathname) {
  return Object.assign({}, ...headerRules.filter((r) => r.test.test(pathname)).map((r) => r.headers));
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.wasm': 'application/wasm',
  '.data': 'application/octet-stream',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
};

async function isFile(path) {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url ?? '/', 'http://localhost');
  let file = join(dist, normalize(decodeURIComponent(pathname)));
  if (!file.startsWith(dist)) {
    res.writeHead(403).end();
    return;
  }
  if (pathname.startsWith('/api/afip/')) {
    res.writeHead(404, globalHeaders).end();
    return;
  }
  if (pathname.endsWith('/') || !(await isFile(file))) {
    // Same rule as the hosting rewrite: extensionless paths get index.html.
    if (!/^\/[^.]*$/.test(pathname)) {
      res.writeHead(404, globalHeaders).end();
      return;
    }
    file = join(dist, 'index.html');
  }
  const ext = extname(file);
  const served = file === join(dist, 'index.html') ? '/index.html' : pathname;
  // The Cache-Control rules of firebase.json, so a test run sees what production sends (1 h where none applies).
  const headers = { 'Cache-Control': 'public, max-age=3600', ...headersFor(served), 'Content-Type': MIME[ext] ?? 'application/octet-stream' };
  res.writeHead(200, headers).end(await readFile(file));
});

server.listen(port, () => console.log(`Serving ${dist} on http://localhost:${port}`));
