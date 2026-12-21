import path from 'node:path';
import puppeteer, { type Browser, type LaunchOptions } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const appDir = path.resolve(__dirname, '../fixtures/app-route');

test('boots a conventional file route from a direct visit', async () => {
  const port = await getPort();
  let app: Awaited<ReturnType<typeof launchApp>> | undefined;
  let browser: Browser | undefined;
  try {
    app = await launchApp(appDir, port);
    browser = await puppeteer.launch(launchOptions as LaunchOptions);
    const page = await browser.newPage();

    const response = await page.goto(`http://localhost:${port}/user`);
    expect(response?.status()).toBe(200);
    // The custom HTML document may have visible content before route startup.
    const route = await page.waitForSelector('main', { visible: true });
    expect(new URL(page.url()).pathname).toBe('/user');
    expect(await route?.evaluate(main => main.innerText.trim())).toBe('User');
  } finally {
    await Promise.all([browser?.close(), app && killApp(app)]);
  }
});
