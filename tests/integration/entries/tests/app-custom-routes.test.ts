import path from 'node:path';
import puppeteer, { type Browser, type LaunchOptions } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const appDir = path.resolve(__dirname, '../fixtures/app-custom-routes');

test('starts file-system routes with the custom client entry', async () => {
  const port = await getPort();
  const origin = `http://localhost:${port}`;
  let app: Awaited<ReturnType<typeof launchApp>> | undefined;
  let browser: Browser | undefined;
  try {
    app = await launchApp(appDir, port);
    browser = await puppeteer.launch(launchOptions as LaunchOptions);
    const page = await browser.newPage();

    for (const [pathname, text] of [
      ['/', 'Modern APP'],
      ['/user', 'User'],
    ]) {
      const response = await page.goto(`${origin}${pathname}`);
      expect(response?.status(), `document at ${pathname}`).toBe(200);
      await page.waitForSelector('#root > *', { visible: true });
      expect(new URL(page.url()).pathname).toBe(pathname);
      expect(
        await page.$eval('#root', root =>
          (root as HTMLElement).innerText.trim(),
        ),
      ).toBe(text);
      expect(await page.title()).toBe('Custom route startup');
    }
  } finally {
    await Promise.all([browser?.close(), app && killApp(app)]);
  }
});
