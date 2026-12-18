import path from 'node:path';
import { verifySelectedPages } from './verifySelectedPages';

test('compiles and opens only the requested page even when the other entries are broken', async () => {
  await verifySelectedPages(
    path.resolve(__dirname, '../fixtures/select-one-entry'),
    { foo: 'Foo workspace' },
    ['bar', 'baz'],
  );
});
