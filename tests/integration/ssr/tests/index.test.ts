import path from 'node:path';
import puppeteer, { type Page } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const fixture = path.resolve(__dirname, '../fixtures/init');

async function withPage(check: (page: Page, origin: string) => Promise<void>) {
  const app = await createIsolatedTestApp(fixture);
  let server: Awaited<ReturnType<typeof launchApp>> | undefined;
  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;

  try {
    const port = await getPort();
    server = await launchApp(app.appDir, port);
    browser = await puppeteer.launch(launchOptions);
    const page = await browser.newPage();
    try {
      await check(page, `http://localhost:${port}`);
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
}

test('preserves rendered content and customizations in the server entry response', async () => {
  await withPage(async (page, origin) => {
    await page.setJavaScriptEnabled(false);
    const response = await page.goto(origin);
    expect(response?.status()).toBe(200);
    expect(response?.headers()['x-custom-value']).toBe('abc');
    expect(await page.$eval('main h1', el => el.textContent)).toBe(
      'Hello, Modern.js.',
    );
    expect(
      await page.$eval(
        'aside[aria-label="Account help"]',
        el => el.textContent,
      ),
    ).toBe('Account support');
  });
});

test('retains request-specific initial data and uses the browser default only when absent', async () => {
  await withPage(async (page, origin) => {
    for (const [query, initial, interactive] of [
      ['profile=first', 'Server profile first', 'Server profile first'],
      ['browser=true', '', 'Browser default'],
      ['profile=second', 'Server profile second', 'Server profile second'],
    ]) {
      const url = `${origin}/?${query}`;
      await page.setJavaScriptEnabled(false);
      expect((await page.goto(url))?.status()).toBe(200);
      expect(await page.$eval('#data', el => el.textContent)).toBe(initial);

      await page.setJavaScriptEnabled(true);
      expect((await page.goto(url))?.status()).toBe(200);
      expect(await page.$eval('output', el => el.textContent)).toBe('');
      await page.locator('aria/Confirm profile').click();
      await page.waitForFunction(
        value => document.querySelector('output')?.textContent === value,
        {},
        interactive,
      );
      expect(await page.$eval('#data', el => el.textContent)).toBe(interactive);
    }
  });
});
