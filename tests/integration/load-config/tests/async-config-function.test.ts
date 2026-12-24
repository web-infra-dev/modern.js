import { existsSync } from 'node:fs';
import path from 'node:path';
import { builtHomepage } from './homepage';

const appDir = path.resolve(__dirname, '../fixtures/async-config-function');

test('build publishes the asynchronously titled homepage only under the configured root', async () => {
  const home = await builtHomepage(appDir, 'dist/handbook');
  expect(home.titles).toEqual(['Contributor handbook']);
  expect(existsSync(path.join(appDir, 'dist/html/index/index.html'))).toBe(
    false,
  );
});
