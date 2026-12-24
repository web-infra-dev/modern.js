import path from 'node:path';
import { verifySelectedPages } from './verifySelectedPages';

test('opens both comma-selected pages in the same dev server even when the third entry is broken', async () => {
  await verifySelectedPages(
    path.resolve(__dirname, '../fixtures/select-mul-entry'),
    { foo: 'Foo workspace', bar: 'Bar workspace' },
    ['baz'],
  );
});
