import path from 'node:path';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const appDir = path.resolve(__dirname, '..');

describe('server.routes with overlapping fixed and dynamic paths', () => {
  let app: unknown;
  let origin: string;
  let page: Page;
  let browser: Browser;

  beforeAll(async () => {
    const port = await getPort();
    origin = `http://127.0.0.1:${port}`;
    app = await launchApp(appDir, port);
    browser = await puppeteer.launch(launchOptions as any);
    page = await browser.newPage();
  });

  afterAll(async () => {
    try {
      await browser?.close();
    } finally {
      if (app) await killApp(app);
    }
  });

  test.each([
    ['/detail/1', 'BBB'],
    ['/detail/12', 'CCC'],
    ['/detail/123', 'AAA'],
  ])(
    'serves only the matching SSR entry at %s',
    async (pathname, entryText) => {
      const response = await page.goto(`${origin}${pathname}`);
      expect(response?.status()).toBe(200);

      // Read the response, not the hydrated DOM or text embedded in scripts.
      const bodyText = await page.evaluate(
        html => {
          const { body } = new DOMParser().parseFromString(html, 'text/html');
          body.querySelectorAll('script, style').forEach(el => el.remove());
          return body.textContent?.trim();
        },
        await response!.text(),
      );
      expect(bodyText).toBe(entryText);
    },
  );
});
