import path from 'node:path';
import puppeteer from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const fixture = path.resolve(__dirname, '../fixtures/partial');
const csrRoutes = [
  { pathname: '/one', selector: 'text/root page', text: 'root page' },
  { pathname: '/one/a', selector: '.page-a', text: 'PageA Data' },
  { pathname: '/one/b/d', selector: '.page-d', text: 'PageD Data' },
];

test('renders only the selected route on the server and loads its data on navigation', async () => {
  const app = await createIsolatedTestApp(fixture);
  let server: Awaited<ReturnType<typeof launchApp>> | undefined;
  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;

  try {
    const port = await getPort();
    server = await launchApp(app.appDir, port);
    const origin = `http://localhost:${port}`;
    browser = await puppeteer.launch(launchOptions);

    const reader = await browser.newPage();
    try {
      await reader.setJavaScriptEnabled(false);
      await reader.setExtraHTTPHeaders({
        'x-catalog-selection': 'Direct inventory',
      });
      expect((await reader.goto(`${origin}/one/b`))?.status()).toBe(200);
      expect(await reader.$eval('#root_layout h1', el => el.textContent)).toBe(
        'root layout',
      );
      expect(await reader.$eval('.page-b p', el => el.textContent)).toBe(
        'Direct inventory',
      );
      await reader.setExtraHTTPHeaders({});

      for (const { pathname, selector } of csrRoutes) {
        expect((await reader.goto(`${origin}${pathname}`))?.status()).toBe(200);
        expect(await reader.$('#root_layout'), pathname).toBeNull();
        expect(await reader.$(selector), pathname).toBeNull();
      }
    } finally {
      await reader.close();
    }

    const page = await browser.newPage();
    try {
      for (const { pathname, selector, text } of csrRoutes) {
        expect((await page.goto(`${origin}${pathname}`))?.status()).toBe(200);
        await page.waitForSelector('#root_layout h1', { visible: true });
        expect(await page.$eval('#root_layout h1', el => el.textContent)).toBe(
          'root layout',
        );
        const content = await page.waitForSelector(selector, { visible: true });
        expect(await content?.evaluate(el => el.textContent)).toContain(text);
      }
      await page.goto(`${origin}/one/a`);
      await page.waitForSelector('.page-a', { visible: true });
      await page.evaluate(() => {
        document.body.dataset.visit = 'initial';
      });
      await page.setExtraHTTPHeaders({
        'x-catalog-selection': 'Navigated inventory',
      });
      await page.locator('#root_layout .b-btn').click();
      await page.waitForSelector('.page-b p', { visible: true });
      expect(page.url()).toBe(`${origin}/one/b`);
      expect(await page.$eval('.page-b p', el => el.textContent)).toBe(
        'Navigated inventory',
      );
      expect(await page.$('.page-a')).toBeNull();
      expect(await page.evaluate(() => document.body.dataset.visit)).toBe(
        'initial',
      );
    } finally {
      await page.close();
    }
  } finally {
    try {
      await browser?.close();
    } finally {
      try {
        if (server) await killApp(server);
      } finally {
        await app.cleanup();
      }
    }
  }
});
