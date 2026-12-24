import path from 'node:path';
import { builtHomepage, devHomepage } from './homepage';

const appDir = path.resolve(__dirname, '../fixtures/config-function-params');

test('the development/dev configuration serves the preview title', async () => {
  expect((await devHomepage(appDir)).titles).toEqual(['Handbook preview']);
});

test('the production/build configuration publishes the release title', async () => {
  expect((await builtHomepage(appDir)).titles).toEqual(['Published handbook']);
});
