import path from 'node:path';
import puppeteer from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const fixture = path.resolve(__dirname, '../fixtures/loadable');
const componentText = 'Hello, Loadable Component!';
const chunkNamespace = 'modernJsLoadableChunks';
const button = '#loadable-hydration-button';

test('serves and hydrates the loadable component using the configured chunk namespace', async () => {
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
      expect((await reader.goto(origin))?.status()).toBe(200);
      const content = await reader.waitForSelector(`text/${componentText}`, {
        visible: true,
        timeout: 3000,
      });
      expect(await content?.evaluate(el => el.textContent)).toBe(componentText);
      expect(await reader.$eval(button, el => el.textContent)).toBe(
        'Hydration count: 0',
      );

      const componentUrl = new URL('/lazy-components/account-card.js', origin)
        .href;
      const scriptUrls = await reader.$$eval('script[src]', scripts =>
        scripts.map(script => (script as HTMLScriptElement).src),
      );
      expect(scriptUrls.filter(url => url === componentUrl)).toHaveLength(1);
      const componentResponse = await fetch(componentUrl);
      expect(componentResponse.status).toBe(200);
      const componentScript = await componentResponse.text();
      expect(componentScript).toContain(componentText);
      expect(componentScript).toContain(chunkNamespace);
    } finally {
      await reader.close();
    }

    const page = await browser.newPage();
    try {
      expect((await page.goto(origin))?.status()).toBe(200);
      await expect
        .poll(
          async () => {
            const current = await page.$eval(button, el => el.textContent);
            if (current === 'Hydration count: 0') {
              await page.locator(button).click();
            }
            return page.$eval(button, el => el.textContent);
          },
          { timeout: 5000 },
        )
        .toBe('Hydration count: 1');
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
