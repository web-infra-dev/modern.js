import path from 'node:path';
import { devHomepage } from './homepage';

const appDir = path.resolve(__dirname, '../fixtures/local-config-function');

test('dev combines the title computed by the local function with the shared description', async () => {
  expect(await devHomepage(appDir)).toEqual({
    titles: ['Handbook (development)'],
    descriptions: ['Guides for contributors'],
  });
});
