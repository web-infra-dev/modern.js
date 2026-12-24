import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import puppeteer, { type LaunchOptions } from 'puppeteer';
import {
  createIsolatedTestApp,
  launchOptions,
  modernBuild,
} from '../../../utils/modernTestUtils';

test('publishes both the middleware addition and the application content', async () => {
  const { appDir, cleanup } = await createIsolatedTestApp(
    join(__dirname, '../fixtures/web-server'),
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
      const body = await page.evaluate(() => document.body.innerText);
      expect(body).toContain('bytedance');
      expect(body).toContain('Hello, Modern.js');
    } finally {
      await browser.close();
    }
  } finally {
    await cleanup();
  }
});
