import { expectThemeSwatches, withDevPage } from './utils';

rstest.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

test('renders the project theme registered through the Tailwind v3 PostCSS config', async () => {
  await withDevPage('tailwindcss-v3', expectThemeSwatches);
});

test('displays the size and background of the twin.macro component', async () => {
  await withDevPage('tailwindcss-v3', async page => {
    const swatch = await page.waitForSelector(
      '::-p-aria(Macro swatch[role="image"])',
      {
        visible: true,
      },
    );
    const appearance = await swatch?.evaluate(el => {
      const { width, height } = el.getBoundingClientRect();
      return {
        width,
        height,
        background: getComputedStyle(el).backgroundColor,
      };
    });
    expect(appearance, 'macro appearance').toEqual({
      width: 200,
      height: 50,
      background: 'rgb(253, 224, 71)',
    });
  });
});
