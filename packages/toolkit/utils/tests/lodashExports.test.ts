import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const lodashDirectory = path.resolve(__dirname, '../compiled/lodash');
const esmEntry = path.join(lodashDirectory, 'index.mjs');

describe('compiled lodash ESM entry', () => {
  // Load both modules in a fresh Node process so Rstest's module handling
  // cannot change which lodash-es files the entry resolves to.
  it('exports the same bindings as lodash-es', () => {
    const output = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { pathToFileURL } from 'node:url';
const entry = await import(pathToFileURL(process.argv[1]).href);
const lodash = await import('lodash-es');
const expected = Object.keys(lodash).filter(name => name !== 'default').sort();
const actual = Object.keys(entry).sort();
console.log(JSON.stringify({
  missing: expected.filter(name => !actual.includes(name)),
  extra: actual.filter(name => !expected.includes(name)),
  different: expected.filter(name => entry[name] !== lodash[name]),
  count: actual.length,
}));`,
        esmEntry,
      ],
      { cwd: lodashDirectory, encoding: 'utf-8' },
    );

    const result = JSON.parse(output);
    expect(result.missing).toEqual([]);
    expect(result.extra).toEqual([]);
    expect(result.different).toEqual([]);
    expect(result.count).toBeGreaterThan(300);
  });

  // A bundler builds only the imported functions when each one comes from its
  // own file and the entry is free of side effects. `export * from 'lodash-es'`
  // or `export { a, b } from 'lodash-es'` makes it build every lodash module.
  it('re-exports each function from its own file', () => {
    // A Windows checkout may convert the line endings to CRLF.
    const statements = readFileSync(esmEntry, 'utf-8')
      .split(/\r?\n/)
      .filter(line => line.startsWith('export'));

    expect(statements.length).toBeGreaterThan(300);
    for (const statement of statements) {
      expect(statement).toMatch(
        /^export \{ default as [A-Za-z]+ \} from 'lodash-es\/[A-Za-z]+\.js';$/,
      );
    }
  });

  it('is marked as free of side effects', () => {
    const pkg = JSON.parse(
      readFileSync(path.join(lodashDirectory, 'package.json'), 'utf-8'),
    );
    expect(pkg.sideEffects).toBe(false);
  });
});
