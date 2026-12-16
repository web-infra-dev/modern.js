import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from '@rstest/core';

const dir = path.dirname(fileURLToPath(import.meta.url));

it('keeps host vocabulary and module references out of every core implementation', () => {
  const files = readdirSync(dir, { recursive: true }).filter(
    f => f.endsWith('.mjs') && !f.endsWith('.test.mjs'),
  );
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    const source = readFileSync(path.join(dir, file), 'utf8');
    for (const token of [
      '../modern',
      'modern/',
      'tests/utils',
      'modernTestUtils',
      'launchOptions',
      'modern.config',
      '.modern-js',
      '@modern-js',
      'createBuilder',
      'rsbuild',
      'rspack',
      'rstest',
      'puppeteer',
      'packages/',
    ])
      expect(source.toLowerCase(), `${file}: ${token}`).not.toContain(
        token.toLowerCase(),
      );
  }
});
