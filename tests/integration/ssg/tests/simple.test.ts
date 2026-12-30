import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import puppeteer, { type LaunchOptions } from 'puppeteer';
import {
  createIsolatedTestApp,
  launchOptions,
  modernBuild,
} from '../../../utils/modernTestUtils';

test('publishes a homepage that can be read without JavaScript', async () => {
  const { appDir, cleanup } = await createIsolatedTestApp(
    join(__dirname, '../fixtures/simple'),
  );
  try {
    const build = await modernBuild(appDir);
    expect(build.code, build.stdout + build.stderr).toBe(0);
    const html = await readFile(
      join(appDir, 'dist/html/index/index.html'),
      'utf8',
    );

    const browser = await puppeteer.launch(launchOptions as LaunchOptions);
    try {
      const page = await browser.newPage();
      await page.setJavaScriptEnabled(false);
      await page.setContent(html);
      expect(await page.evaluate(() => document.body.innerText.trim())).toBe(
        'Hello, Modern.js',
      );
    } finally {
      await browser.close();
    }
  } finally {
    await cleanup();
  }
});
