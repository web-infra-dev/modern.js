import path from 'node:path';
import puppeteer, { type LaunchOptions } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';
import { fixtures } from './utils';

rstest.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

test('applies the plugin registered through tools.postcss to the page', async () => {
  const appDir = path.resolve(fixtures, 'tailwindcss-v4-tools');
  const port = await getPort();
  const app = await launchApp(appDir, port);
  try {
    const browser = await puppeteer.launch(launchOptions as LaunchOptions);
    try {
      const page = await browser.newPage();
      await page.goto(`http://localhost:${port}`);

      const plainBorder = await page
        .locator('::-p-text(Plain CSS sample)')
        .map(element => getComputedStyle(element).borderLeft)
        .wait();
      expect(plainBorder, 'ordinary stylesheet border').toBe(
        '3px solid rgb(23, 75, 111)',
      );

      const themeColor = await page
        .locator('::-p-text(Project theme color)')
        .map(element => getComputedStyle(element).backgroundColor)
        .wait();
      expect(themeColor, 'project theme background').toBe('rgb(0, 0, 255)');
    } finally {
      await browser.close();
    }
  } finally {
    await killApp(app);
  }
});
