import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import puppeteer, { type Browser, type LaunchOptions } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

test('serves the CSR homepage without writing its HTML or scripts to disk', async () => {
  const { appDir, cleanup } = await createIsolatedTestApp(
    path.resolve(__dirname, '..'),
  );
  const dist = path.join(appDir, 'dist');
  let app: Awaited<ReturnType<typeof launchApp>>;
  let browser: Browser | undefined;
  try {
    const port = await getPort();
    const origin = `http://localhost:${port}`;
    app = await launchApp(appDir, port);
    const { routes } = JSON.parse(
      await readFile(path.join(dist, 'route.json'), 'utf8'),
    );
    const homepage = routes.find(
      (route: { urlPath: string }) => route.urlPath === '/',
    );
    expect(homepage?.entryPath).toMatch(/\.html$/);

    browser = await puppeteer.launch(launchOptions as LaunchOptions);
    const page = await browser.newPage();
    const pageErrors: unknown[] = [];
    page.on('pageerror', error => pageErrors.push(error));
    const scripts: string[] = [];
    page.on('response', response => {
      const url = new URL(response.url());
      if (
        url.origin === origin &&
        response.request().resourceType() === 'script' &&
        response.ok()
      ) {
        scripts.push(decodeURIComponent(url.pathname));
      }
    });
    const response = await page.goto(`${origin}${homepage.urlPath}`);
    expect(response?.ok()).toBe(true);
    await page.waitForSelector('main h1', { visible: true });
    expect(await page.$eval('main h1', el => el.textContent)).toBe(
      'Development preview',
    );
    expect(pageErrors).toEqual([]);
    expect(scripts.length).toBeGreaterThan(0);

    const assets = [homepage.entryPath, ...scripts];
    expect(assets.filter(asset => existsSync(path.join(dist, asset)))).toEqual(
      [],
    );
  } finally {
    await Promise.all([browser?.close(), app && killApp(app)]).finally(cleanup);
  }
});
