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

const fixtureDir = path.resolve(__dirname, '../fixtures/fallback');

describe.each([true, false])('external CSR fallback allowed: %s', allowed => {
  let fixture: Awaited<ReturnType<typeof createIsolatedTestApp>>;
  let app: ChildProcess | undefined;
  let browser: Browser | undefined;
  let origin: string;

  beforeAll(async () => {
    fixture = await createIsolatedTestApp(fixtureDir);
    const port = await getPort();
    origin = `http://localhost:${port}`;
    app = await launchApp(
      fixture.appDir,
      port,
      {},
      {
        ALLOW_EXTERNAL_FALLBACK: String(allowed),
      },
    );
    browser = await puppeteer.launch(launchOptions as any);
  });
  afterAll(async () => {
    await browser?.close();
    if (app) await killApp(app);
    await fixture?.cleanup();
  });

  test('isolates document rendering for the header, query, middleware and normal request', async () => {
    const visits = [
      { url: '/', header: true, serverRendered: !allowed },
      { url: '/?csr=true', serverRendered: !allowed },
      { url: '/?fallback=true', serverRendered: false },
      { url: '/', serverRendered: true },
    ];
    for (const { url, header, serverRendered } of visits) {
      const page = await browser!.newPage();
      try {
        if (header)
          await page.setExtraHTTPHeaders({ 'x-modern-ssr-fallback': '1' });
        const response = await page.goto(origin + url);
        expect(response?.status()).toBe(200);
        const initial = await page.evaluate(
          html => {
            const doc = new DOMParser().parseFromString(html, 'text/html');
            return ['main h1', 'main p'].map(
              sel => doc.querySelector(sel)?.textContent ?? null,
            );
          },
          await response!.text(),
        );
        expect(initial).toEqual(
          serverRendered ? ['Root layout', 'page'] : [null, null],
        );
        await page.waitForSelector('main p', { visible: true });
        expect(await page.$eval('main', main => main.innerText)).toMatch(
          /Root layout\s*page/,
        );
      } finally {
        await page.close();
      }
    }
  });
});
