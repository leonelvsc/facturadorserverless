// @vitest-environment node
/// <reference types="node" />
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { COLOR_SCHEME_KEY } from './theme';

describe('the inline theme script in index.html', () => {
  it('is allowed by the CSP of firebase.json, by its hash, and reads the key Theme stores', async () => {
    const html = await readFile(join(process.cwd(), 'src/index.html'), 'utf8');
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toContain(`'${COLOR_SCHEME_KEY}'`);
    const hash = `'sha256-${createHash('sha256').update(scripts[0]).digest('base64')}'`;
    const firebase = JSON.parse(await readFile(join(process.cwd(), 'firebase.json'), 'utf8')) as {
      hosting: { headers: { headers: { key: string; value: string }[] }[] };
    };
    const csp = firebase.hosting.headers.flatMap((h) => h.headers).find((h) => h.key === 'Content-Security-Policy')!.value;
    expect(csp.split(';').find((d) => d.trim().startsWith('script-src'))!.split(' ')).toContain(hash);
  });
});
