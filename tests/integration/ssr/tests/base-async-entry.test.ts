import path from 'node:path';
import puppeteer from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const fixture = path.resolve(__dirname, '../fixtures/base-async-entry');

test('delivers styled, interactive SSR with the async entry assets in the document', async () => {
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
      const shell = 'section[aria-label="Application shell"]';
      const heading = await reader.waitForSelector(`${shell} main h1`, {
        visible: true,
      });
      expect(await heading?.evaluate(el => el.textContent)).toBe(
        'Async entry counter',
      );
      expect(
        await reader.$eval('main', el => getComputedStyle(el).backgroundColor),
      ).toBe('rgb(240, 240, 240)');
      expect(await reader.$eval('main output', el => el.textContent)).toBe('0');
      const stylesheet = await reader.$eval('main', el => {
        const sheet = [...document.styleSheets].find(
          candidate =>
            candidate.ownerNode instanceof HTMLLinkElement &&
            [...candidate.cssRules].some(
              rule =>
                rule instanceof CSSStyleRule &&
                el.matches(rule.selectorText) &&
                rule.style.backgroundColor === 'rgb(240, 240, 240)',
            ),
        );
        return sheet?.href;
      });
      expect(stylesheet).toBeTruthy();
      const css = await fetch(stylesheet!);
      expect(css.status).toBe(200);
      expect(css.headers.get('content-type')).toContain('text/css');
      await css.text();

      // Use the fixture's public chunk path and identify the script containing
      // the application shell, not just any asynchronously split route module.
      const scriptUrls = await reader.$$eval('script[src]', scripts =>
        scripts
          .map(script => (script as HTMLScriptElement).src)
          .filter(url => new URL(url).pathname.startsWith('/on-demand/')),
      );
      const deliveredScripts = await Promise.all(
        scriptUrls.map(async url => {
          const response = await fetch(url);
          expect(response.status, url).toBe(200);
          return response.text();
        }),
      );
      expect(
        deliveredScripts.some(source => source.includes('Application shell')),
      ).toBe(true);
    } finally {
      await reader.close();
    }

    const page = await browser.newPage();
    try {
      expect((await page.goto(origin))?.status()).toBe(200);
      const count = () => page.$eval('main output', el => el.textContent);
      expect(await count()).toBe('0');
      await expect
        .poll(async () => {
          if ((await count()) === '0') {
            await page.locator('aria/Increment').click();
          }
          return count();
        })
        .toBe('1');
    } finally {
      await page.close();
    }
  } finally {
    try {
      await browser?.close();
    } finally {
      try {
        if (server) {
          await killApp(server);
        }
      } finally {
        await app.cleanup();
      }
    }
  }
});
