import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordHitKey } from '../core/mutation-runtime.mjs';
import { runTest } from '../modern/runner.mjs';

const localFile = name => fileURLToPath(new URL(name, import.meta.url));

function findPackage(dir) {
  for (const ext of ['mts', 'ts', 'mjs', 'js', 'cts', 'cjs']) {
    const config = 'rstest.config.' + ext;
    if (existsSync(path.join(dir, config))) return { root: dir, config };
  }
  if (existsSync(path.join(dir, 'package.json'))) return { root: dir };
  const parent = path.dirname(dir);
  if (dir !== parent) return findPackage(parent);
}

export function createRunner(dir, source, test, testNamePattern) {
  const { root, config } = findPackage(path.dirname(test)) ?? {
    root: path.dirname(test),
  };
  const relative = path.relative(root, source);
  assert.ok(
    !relative.startsWith('..' + path.sep) &&
      !path.isAbsolute(relative) &&
      !relative.split(path.sep).includes('node_modules'),
    'Source and test must belong to the same package',
  );
  assert.notEqual(
    root,
    path.resolve(localFile('../../../')),
    'Expected a package-level Rstest project',
  );
  const copy = path.join(dir, 'package');
  const hits = path.join(dir, 'hits');
  const wrapper = path.join(dir, 'rstest.config.mts');
  symlinkSync(
    localFile('../../../node_modules'),
    path.join(dir, 'node_modules'),
    'junction',
  );
  writeFileSync(
    wrapper,
    [
      config
        ? `import base from './package/${config}';`
        : 'const base = { globals: true };',
      `import instrument from ${JSON.stringify(localFile('./instrument.mjs'))};`,
      `export default instrument(base, ${JSON.stringify(copy)}, ${JSON.stringify(localFile('./setup.mjs'))});`,
    ].join('\n'),
  );

  return async code => {
    // A mutation can enable writes that the original test never performs.
    // Start each process with a fresh package, sharing only dependencies.
    rmSync(copy, { recursive: true, force: true });
    cpSync(root, copy, {
      recursive: true,
      verbatimSymlinks: true,
      filter: file =>
        file === root ||
        !['node_modules', '.git'].includes(path.basename(file)),
    });
    const modules = path.join(root, 'node_modules');
    if (existsSync(modules))
      symlinkSync(modules, path.join(copy, 'node_modules'), 'junction');
    writeFileSync(
      path.join(copy, relative),
      code + `\n;globalThis[Symbol.for("${recordHitKey}")]("loaded");\n`,
    );
    writeFileSync(hits, '');
    const result = await runTest(
      copy,
      path.join(copy, path.relative(root, test)),
      { CI: 'true', UNIT_VERIFIER_HITS: hits },
      testNamePattern,
      false,
      wrapper,
    );
    const records = readFileSync(hits, 'utf8').trim().split('\n');
    assert.ok(
      records.includes('loaded'),
      'Source not executed by the selected test: ' + source,
    );
    return { ...result, records };
  };
}
