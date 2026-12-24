import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import puppeteer, { type Browser } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const source = path.resolve(__dirname, '../fixtures/init');

describe('custom SSR entry and initial data', () => {
  let fixture: Awaited<ReturnType<typeof createIsolatedTestApp>>;
  let app: ChildProcess | undefined;
  let browser: Browser | undefined;
  let origin: string;
  beforeAll(async () => {
    fixture = await createIsolatedTestApp(source);
    const port = await getPort();
    origin = `http://localhost:${port}`;
    app = await launchApp(fixture.appDir, port);
    browser = await puppeteer.launch(launchOptions as any);
  });
  afterAll(async () => {
    await browser?.close();
    if (app) await killApp(app);
    await fixture?.cleanup();
  });

  test.each([false, true])(
    'hands off the original page (browser-only data: %s)',
    async browserOnly => {
      const page = await browser!.newPage();
      const name = `server-${randomUUID()}`;
      try {
        await page.setExtraHTTPHeaders({ 'x-initial-name': name });
        // Capture the first parsed node, not whatever node React leaves after hydration.
        await page.evaluateOnNewDocument(() => {
          const observer = new MutationObserver(() => {
            const output = document.querySelector('#data');
            if (output) {
              Object.defineProperty(window, 'firstValueOutput', {
                value: output,
              });
              observer.disconnect();
            }
          });
          observer.observe(document, { childList: true, subtree: true });
        });
        const response = await page.goto(
          origin + (browserOnly ? '/?browser=true' : '/'),
        );
        expect(response?.status()).toBe(200);
        expect(response!.headers()['x-custom-value']).toBe('abc');
        const initial = await page.evaluate(
          html => {
            const doc = new DOMParser().parseFromString(html, 'text/html');
            return ['h1', '#data', 'footer'].map(
              selector => doc.querySelector(selector)?.textContent,
            );
          },
          await response!.text(),
        );
        expect(initial).toEqual([
          'Initial data',
          browserOnly ? '' : name,
          'Custom response',
        ]);

        await page.waitForSelector('button:enabled');
        await page.click('button');
        const expected = browserOnly ? 'client' : name;
        await expect
          .poll(() => page.$eval('#confirmed', out => out.textContent))
          .toBe(expected);
        expect(
          await page.$eval('#data', out => ({
            value: out.textContent,
            original: out === Reflect.get(window, 'firstValueOutput'),
          })),
        ).toEqual({ value: expected, original: true });
      } finally {
        await page.close();
      }
    },
  );
});
