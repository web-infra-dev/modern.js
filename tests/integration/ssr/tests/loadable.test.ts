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

const source = path.resolve(__dirname, '../fixtures/loadable');

test('hydrates the split loadable component using the final custom chunk global', async () => {
  const fixture = await createIsolatedTestApp(source);
  let app: ChildProcess | undefined;
  let browser: Browser | undefined;
  try {
    const port = await getPort();
    app = await launchApp(fixture.appDir, port);
    browser = await puppeteer.launch(launchOptions as any);
    const page = await browser.newPage();
    const scripts = new Set<string>();
    page.on('response', response => {
      if (response.ok() && response.request().resourceType() === 'script')
        scripts.add(new URL(response.url()).pathname);
    });
    const response = await page.goto(`http://localhost:${port}`, {
      waitUntil: 'networkidle0',
    });
    expect(response?.status()).toBe(200);
    const initial = await page.evaluate(
      html => {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const button = doc.querySelector('#loadable-hydration-button');
        return {
          control: button?.textContent,
          component: button?.parentElement?.textContent,
        };
      },
      await response!.text(),
    );
    expect(initial.control).toBe('Hydration count: 0');
    expect(initial.component).toContain('Hello, Loadable Component!');
    expect(
      [...scripts].some(url => /\/interactive-card(?:\.[^/]+)?\.js$/.test(url)),
    ).toBe(true);
    expect(
      await page.evaluate(() =>
        Array.isArray(Reflect.get(window, 'modernJsLoadableChunks')),
      ),
    ).toBe(true);
    await page.click('#loadable-hydration-button');
    await page.waitForFunction(
      () =>
        document.querySelector('#loadable-hydration-button')?.textContent ===
        'Hydration count: 1',
    );
  } finally {
    await browser?.close();
    if (app) await killApp(app);
    await fixture.cleanup();
  }
});
