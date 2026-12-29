import path from 'node:path';
import { fixtures, launchAppWithPage } from './utils';

rstest.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

test('preserves the project PostCSS plugin when applying Modern.js defaults', async () => {
  const { page, clear } = await launchAppWithPage(
    path.resolve(fixtures, 'tailwindcss-v4'),
  );
  try {
    const palette = await page
      .locator('section')
      .map(element => getComputedStyle(element).borderLeft)
      .wait();
    expect(palette, 'ordinary stylesheet border').toBe(
      '3px solid rgb(23, 75, 111)',
    );

    for (const [label, color] of [
      ['Primary color', 'rgb(0, 0, 255)'],
      ['Secondary color', 'rgb(255, 255, 0)'],
    ] as const) {
      const swatch = await page.waitForSelector(`::-p-text(${label})`, {
        visible: true,
      });
      if (!swatch) throw new Error(`Missing ${label} swatch`);
      const background = await swatch.evaluate(
        element => getComputedStyle(element).backgroundColor,
      );
      expect(background, label).toBe(color);
    }
  } finally {
    await clear();
  }
});
