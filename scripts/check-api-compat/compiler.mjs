import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

function load() {
  const file = fileURLToPath(import.meta.url);
  for (const anchor of [
    resolve(dirname(file), '../check-dependencies/package.json'),
    resolve(dirname(file), '../rslib/package.json'),
    file,
  ]) {
    try {
      return createRequire(anchor)('typescript');
    } catch (e) {
      if (e.code !== 'MODULE_NOT_FOUND') throw e;
    }
  }
  throw new Error('Install workspace TypeScript before running the checker');
}
export const ts = load();
