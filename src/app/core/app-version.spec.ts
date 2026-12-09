// @vitest-environment node
/// <reference types="node" />
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { APP_VERSION } from './app-version';

describe('APP_VERSION', () => {
  it("is package.json's version, so a release that bumps one has to bump the other", async () => {
    const pkg = JSON.parse(await readFile(join(process.cwd(), 'package.json'), 'utf8')) as { version: string };
    expect(APP_VERSION).toBe(pkg.version);
    // npm's own rule for a version: semver, so no zero-padded parts.
    expect(APP_VERSION).toMatch(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  });
});
