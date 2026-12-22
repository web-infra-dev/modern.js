import { expectThemeSwatches, withDevPage } from './utils';

rstest.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

test('renders the Tailwind v4 project theme using only tools.postcss', async () => {
  await withDevPage('tailwindcss-v4-tools', expectThemeSwatches);
});
