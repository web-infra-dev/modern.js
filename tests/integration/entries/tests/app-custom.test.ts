import path from 'node:path';
import puppeteer, { type Browser, type LaunchOptions } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const appDir = path.resolve(__dirname, '../fixtures/app-custom');

test('runs the custom client startup for both conventional app entries', async () => {
  const port = await getPort();
  const origin = `http://localhost:${port}`;
  let app: Awaited<ReturnType<typeof launchApp>> | undefined;
  let browser: Browser | undefined;
  try {
    app = await launchApp(appDir, port);
    browser = await puppeteer.launch(launchOptions as LaunchOptions);
    const page = await browser.newPage();

    const pages = [
      ['/', 'Modern APP', 'Main app startup'],
      ['/entry-1', 'Modern APP-1', 'Second app startup'],
    ];
    for (const [pathname, text, title] of pages) {
      const response = await page.goto(`${origin}${pathname}`);
      expect(response?.status(), `document at ${pathname}`).toBe(200);
      await page.waitForSelector('#root > *', { visible: true });
      expect(new URL(page.url()).pathname).toBe(pathname);
      expect(
        await page.$eval('#root', root =>
          (root as HTMLElement).innerText.trim(),
        ),
      ).toBe(text);
      expect(await page.title()).toBe(title);
    }
  } finally {
    await Promise.all([browser?.close(), app && killApp(app)]);
  }
});
