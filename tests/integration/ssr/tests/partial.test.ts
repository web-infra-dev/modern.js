import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import puppeteer, { type Browser } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const source = path.resolve(__dirname, '../fixtures/partial');

test('renders only the selected leaf on the server and runs its loader there on navigation', async () => {
  const fixture = await createIsolatedTestApp(source);
  let app: ChildProcess | undefined;
  let browser: Browser | undefined;
  try {
    const port = await getPort();
    app = await launchApp(fixture.appDir, port);
    browser = await puppeteer.launch(launchOptions as any);
    for (const [route, content] of [
      ['/one/b', 'PageB Data (server)'],
      ['/one', 'root page'],
      ['/one/b/d', 'PageD Data'],
      ['/one/a', 'PageA Data'],
    ]) {
      const page = await browser.newPage();
      try {
        const response = await page.goto(`http://localhost:${port}${route}`);
        expect(response?.status()).toBe(200);
        const layout = await page.evaluate(
          html =>
            new DOMParser()
              .parseFromString(html, 'text/html')
              .querySelector('#root_layout')?.textContent ?? null,
          await response!.text(),
        );
        if (route === '/one/b') {
          expect(layout).toContain('root layout');
          expect(layout).toContain(content);
        } else expect(layout).toBeNull();
        await page.waitForFunction(
          text =>
            document.querySelector('#root_layout')?.textContent?.includes(text),
          {},
          content,
        );
        if (route === '/one/a') {
          const original = await page.evaluateHandle(() => document);
          await page.click('.b-btn');
          await page.waitForSelector('.page-b', { visible: true });
          expect(new URL(page.url()).pathname).toBe('/one/b');
          expect(await page.$eval('.page-b', el => el.textContent)).toContain(
            'PageB Data (server)',
          );
          expect(await original.evaluate(doc => doc === document)).toBe(true);
        }
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser?.close();
    if (app) await killApp(app);
    await fixture.cleanup();
  }
});
