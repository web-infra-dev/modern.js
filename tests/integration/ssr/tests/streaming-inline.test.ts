import path from 'node:path';
import puppeteer from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const fixture = path.resolve(__dirname, '../fixtures/streaming-inline');

test('hydrates the streamed route from JSON without refetching initial data', async () => {
  const app = await createIsolatedTestApp(fixture);
  let server: Awaited<ReturnType<typeof launchApp>> | undefined;
  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;

  try {
    const port = await getPort();
    server = await launchApp(app.appDir, port);
    const directUrl = `http://localhost:${port}/user/37`;
    browser = await puppeteer.launch(launchOptions);
    const page = await browser.newPage();
    try {
      const subsequentRequests: string[] = [];
      page.on('request', request => {
        if (
          !request.isNavigationRequest() &&
          new URL(request.url()).pathname === '/user/37'
        ) {
          subsequentRequests.push(request.url());
        }
      });
      await page.setExtraHTTPHeaders({ 'x-account-region': 'North' });
      const response = await page.goto(directUrl);
      expect(response?.status()).toBe(200);
      const originalHtml = await response!.text();
      const { payloads, executable } = await page.evaluate(html => {
        const original = new DOMParser().parseFromString(html, 'text/html');
        return {
          payloads: [
            ...original.querySelectorAll('script[type="application/json"]'),
          ].map(script => JSON.stringify(JSON.parse(script.textContent ?? ''))),
          executable: [
            ...original.querySelectorAll<HTMLScriptElement>(
              'script:not([src])',
            ),
          ]
            .filter(
              script =>
                !script.type ||
                script.type === 'module' ||
                /(?:java|ecma)script/i.test(script.type),
            )
            .map(script => script.textContent)
            .join('\n'),
        };
      }, originalHtml);
      expect(
        payloads.some(json => json.includes('"x-account-region":"North"')),
      ).toBe(true);
      expect(
        payloads.some(json => json.includes('"account":"Account 37"')),
      ).toBe(true);
      expect(executable).not.toMatch(/"x-account-region"\s*:\s*"North"/);
      expect(executable).not.toMatch(/"account"\s*:\s*"Account 37"/);
      await page.waitForSelector('main #data', { visible: true });
      expect(await page.$eval('main h1', el => el.textContent)).toBe(
        'Account 37',
      );
      expect(await page.$eval('main #data', el => el.textContent)).toBe(
        'user37-18',
      );
      expect(await page.$('#loading')).toBeNull();
      expect(await page.$eval('output', el => el.textContent)).toBe('');
      await page.locator('aria/Select account').click();
      await page.waitForFunction(
        () =>
          document.querySelector('output')?.textContent === 'user37 / North',
      );
      expect(subsequentRequests).toEqual([]);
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
