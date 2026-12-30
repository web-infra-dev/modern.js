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

const source = path.resolve(__dirname, '../fixtures/base-async-pre-entry');

test('runs pre-entry after bootstrap but before the async application reads its value', async () => {
  const fixture = await createIsolatedTestApp(source);
  let app: ChildProcess | undefined;
  let browser: Browser | undefined;
  try {
    const port = await getPort();
    app = await launchApp(fixture.appDir, port);
    browser = await puppeteer.launch(launchOptions as any);
    const page = await browser.newPage();
    // load on an external script fires after execution, unlike a resource response.
    await page.evaluateOnNewDocument(() =>
      document.addEventListener(
        'load',
        event => {
          if (event.target instanceof HTMLScriptElement)
            event.target.dataset.executed = 'true';
        },
        true,
      ),
    );
    let release!: () => void;
    const released = new Promise<void>(resolve => {
      release = resolve;
    });
    const isStartupChunk = (url: string) =>
      new URL(url).pathname.startsWith('/startup-chunks/');
    await page.setRequestInterception(true);
    const pendingChunk = page.waitForRequest(
      request =>
        request.resourceType() === 'script' && isStartupChunk(request.url()),
    );
    page.on('request', request => {
      if (
        request.resourceType() === 'script' &&
        isStartupChunk(request.url())
      ) {
        void released.then(() => request.continue());
      } else void request.continue();
    });
    const navigation = page.goto(`http://localhost:${port}`);
    try {
      await pendingChunk;
      await page.waitForFunction(() => {
        const bootstrap = Array.from(document.scripts).filter(s =>
          new URL(s.src || location.href).pathname.startsWith(
            '/initial-scripts/',
          ),
        );
        return (
          bootstrap.length > 0 &&
          bootstrap.every(s => s.dataset.executed === 'true')
        );
      });
      expect(await page.$eval('#pre-entry-flag', el => el.textContent)).toBe(
        'ssr',
      );
      expect(
        await page.evaluate(() => Reflect.get(window, '__pre_entry_flag')),
      ).toBeUndefined();
    } finally {
      release();
      await navigation;
    }
    await expect
      .poll(() => page.$eval('#pre-entry-flag', el => el.textContent))
      .toBe('1');
    expect(
      await page.evaluate(() => Reflect.get(window, '__pre_entry_flag')),
    ).toBe(1);
  } finally {
    await browser?.close();
    if (app) await killApp(app);
    await fixture.cleanup();
  }
});
