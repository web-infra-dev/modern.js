import { expectThemeSwatches, withDevPage } from './utils';

rstest.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

test('renders the project theme registered through the Tailwind v2 PostCSS config', async () => {
  await withDevPage('tailwindcss-v2', expectThemeSwatches);
});
