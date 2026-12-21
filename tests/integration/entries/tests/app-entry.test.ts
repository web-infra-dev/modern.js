import path from 'node:path';
import puppeteer, { type Browser, type LaunchOptions } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const appDir = path.resolve(__dirname, '../fixtures/app-entry');

test('delivers route data in the first visible content of a direct visit', async () => {
  const port = await getPort();
  const origin = `http://localhost:${port}`;
  let app: Awaited<ReturnType<typeof launchApp>> | undefined;
  let browser: Browser | undefined;
  try {
    app = await launchApp(appDir, port);
    browser = await puppeteer.launch(launchOptions as LaunchOptions);
    const page = await browser.newPage();

    // Record the first laid-out route content before paint. Polling for the
    // expected data instead could miss a visible first frame without it.
    const markName = 'first-visible-route';
    await page.evaluateOnNewDocument(name => {
      const layout = new ResizeObserver(() => {
        const main = document.querySelector('main');
        const text = main?.innerText.trim();
        if (!text || !main?.checkVisibility({ checkOpacity: true })) return;
        performance.mark(name, { detail: text });
        layout.disconnect();
        mount.disconnect();
      });
      const mount = new MutationObserver(() => {
        const main = document.querySelector('main');
        if (main) layout.observe(main);
      });
      mount.observe(document, { childList: true, subtree: true });
    }, markName);

    for (const [pathname, text] of [
      ['/', 'index'],
      ['/about', 'about init data'],
    ]) {
      const response = await page.goto(`${origin}${pathname}`);
      expect(response?.status(), `document at ${pathname}`).toBe(200);
      expect(new URL(page.url()).pathname).toBe(pathname);
      const firstContent = await page.waitForFunction(
        name =>
          (performance.getEntriesByName(name, 'mark')[0] as PerformanceMark)
            ?.detail,
        {},
        markName,
      );
      expect(await firstContent.jsonValue()).toBe(text);
    }
  } finally {
    await Promise.all([browser?.close(), app && killApp(app)]);
  }
});
