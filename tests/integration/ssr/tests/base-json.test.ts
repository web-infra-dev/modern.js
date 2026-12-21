import path from 'node:path';
import puppeteer from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const fixture = path.resolve(__dirname, '../fixtures/base-json');

function containsData(
  node: unknown,
  matches: (value: Record<string, unknown>) => boolean,
): boolean {
  if (!node || typeof node !== 'object') return false;
  const value = node as Record<string, unknown>;
  return (
    matches(value) ||
    Object.values(value).some(item => containsData(item, matches))
  );
}

test('delivers inert JSON data and preserves string SSR loader outcomes', async () => {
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
      for (const id of ['1', '2']) {
        const pathname = `/user/${id}`;
        expect((await reader.goto(`${origin}${pathname}`))?.status()).toBe(200);
        expect(await reader.$eval('#data', el => el.textContent)).toBe(
          `user${id}-18`,
        );
        const payloads: unknown[] = await reader.$$eval(
          'script[type="application/json"]',
          scripts =>
            scripts.map(script => JSON.parse(script.textContent ?? '')),
        );
        expect(
          payloads.some(data =>
            containsData(data, value => value.pathname === pathname),
          ),
        ).toBe(true);
        expect(
          payloads.some(data =>
            containsData(
              data,
              value => value.name === `user${id}` && value.age === 18,
            ),
          ),
        ).toBe(true);
        const executable = await reader.$$eval('script:not([src])', scripts =>
          scripts
            .filter(
              script =>
                !script.type ||
                script.type === 'module' ||
                /(?:java|ecma)script/i.test(script.type),
            )
            .map(script => script.textContent)
            .join('\n'),
        );
        expect(executable).not.toMatch(
          new RegExp(`"pathname"\\s*:\\s*"${pathname}"`),
        );
        expect(executable).not.toMatch(
          new RegExp(`"name"\\s*:\\s*"user${id}"`),
        );
      }

      expect((await reader.goto(`${origin}/error`))?.status()).toBe(500);
      expect(await reader.$eval('.error h2', el => el.textContent)).toBe(
        'error occurs',
      );
      expect(await reader.$('text/never shown')).toBeNull();

      const redirect = await fetch(`${origin}/redirect`, {
        redirect: 'manual',
      });
      expect(redirect.status).toBe(302);
      expect(
        new URL(redirect.headers.get('location') ?? '/missing', origin).href,
      ).toBe(`${origin}/`);
      expect((await reader.goto(`${origin}/redirect`))?.status()).toBe(200);
      expect(reader.url()).toBe(`${origin}/`);
      expect(await reader.$eval('h1', el => el.textContent)).toBe('Accounts');
      expect(await reader.$('text/Redirect page')).toBeNull();
    } finally {
      await reader.close();
    }

    const page = await browser.newPage();
    try {
      expect((await page.goto(`${origin}/user/2`))?.status()).toBe(200);
      expect(await page.$eval('#data', el => el.textContent)).toBe('user2-18');
      await page.evaluate(() => {
        document.body.dataset.visit = 'original';
      });
      await page.locator('aria/Switch to user 1').click();
      await page.waitForFunction(
        () => document.querySelector('#data')?.textContent === 'user1-18',
      );
      expect(page.url()).toBe(`${origin}/user/1`);
      expect(await page.evaluate(() => document.body.dataset.visit)).toBe(
        'original',
      );

      await page.locator('aria/Go Error').click();
      await page.waitForSelector('.error h2', { visible: true });
      expect(await page.$eval('.error h2', el => el.textContent)).toBe(
        'error occurs',
      );
      expect(page.url()).toBe(`${origin}/error`);
      expect(await page.$('text/never shown')).toBeNull();
      expect(await page.evaluate(() => document.body.dataset.visit)).toBe(
        'original',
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
