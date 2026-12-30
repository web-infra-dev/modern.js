import fs from 'fs';
import os from 'os';
import path from 'path';
import { tryResolve } from '../src';

describe('tryResolve', () => {
  let root: string;
  const format = process.env.MODERN_LIB_FORMAT;

  beforeEach(() => {
    // `~` and spaces are percent-encoded in file URLs, e.g. Windows 8.3
    // names such as `C:\Users\RUNNER~1`.
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'modern resolve~1-'));
    const pkgDir = path.join(root, 'node_modules/@scope/pkg');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      '{"name":"@scope/pkg"}',
    );
    fs.writeFileSync(path.join(pkgDir, 'base.json'), '{}');
  });

  afterEach(() => {
    process.env.MODERN_LIB_FORMAT = format;
    if (format === undefined) {
      delete process.env.MODERN_LIB_FORMAT;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('returns a usable file path in the ESM build when the directory has encoded characters', () => {
    process.env.MODERN_LIB_FORMAT = 'esm';
    const resolved = tryResolve('@scope/pkg/base.json', root);
    expect(resolved).toBe(
      path.join(fs.realpathSync(root), 'node_modules/@scope/pkg/base.json'),
    );
    expect(fs.existsSync(resolved)).toBe(true);
  });
});
