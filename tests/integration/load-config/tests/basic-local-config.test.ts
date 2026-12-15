import path from 'node:path';
import { builtHomepage, devHomepage } from './homepage';

const appDir = path.resolve(__dirname, '../fixtures/basic-local-config');

test('dev overrides only the homepage title from the local config object', async () => {
  expect(await devHomepage(appDir)).toEqual({
    titles: ['Handbook preview'],
    descriptions: ['Guides for contributors'],
  });
});

test('build publishes the shared homepage without the local override', async () => {
  expect(await builtHomepage(appDir)).toEqual({
    titles: ['Project handbook'],
    descriptions: ['Guides for contributors'],
  });
});
