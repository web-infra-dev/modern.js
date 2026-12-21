import { rmSync } from 'node:fs';
import path from 'node:path';
import puppeteer, { type Browser, type LaunchOptions } from 'puppeteer';
import {
  getPort,
  killApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

const appDir = path.resolve(__dirname, '../fixtures/app-builder');

test('publishes both independently mounted production pages', async () => {
  rmSync(path.join(appDir, 'dist'), { recursive: true, force: true });
  const build = await modernBuild(appDir);
  expect(build.code, build.stderr).toBe(0);

  const port = await getPort();
  const origin = `http://localhost:${port}`;
  let app: Awaited<ReturnType<typeof modernServe>> | undefined;
  let browser: Browser | undefined;
  try {
    app = await modernServe(appDir, port);
    browser = await puppeteer.launch(launchOptions as LaunchOptions);
    const page = await browser.newPage();

    const pages = [
      ['/entry-1', 'Modern APP 1'],
      ['/entry-2', 'Modern APP 2'],
    ];
    for (const [pathname, text] of pages) {
      const response = await page.goto(`${origin}${pathname}`);
      expect(response?.status(), `document at ${pathname}`).toBe(200);
      await page.waitForSelector('#root > *', { visible: true });
      expect(
        await page.$eval('#root', root =>
          (root as HTMLElement).innerText.trim(),
        ),
      ).toBe(text);
    }
  } finally {
    await Promise.all([browser?.close(), app && killApp(app)]);
  }
});
