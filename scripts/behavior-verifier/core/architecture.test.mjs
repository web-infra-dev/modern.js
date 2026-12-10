import { existsSync, readdirSync, readFileSync } from 'node:fs';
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

it('keeps suite data out of the verifier directory', () => {
  for (const name of ['behaviors.md', 'bindings.json'])
    expect(existsSync(path.resolve(dir, '..', name)), name).toBe(false);
});

it('uses no English semicolons in the skill prose', () => {
  const doc = readFileSync(path.resolve(dir, '../SKILL.md'), 'utf8');
  expect(
    doc.replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1\s*$/gm, ''),
  ).not.toContain(';');
});
